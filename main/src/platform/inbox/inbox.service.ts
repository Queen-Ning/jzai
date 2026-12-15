import {
  BadGatewayException, BadRequestException, ConflictException, ForbiddenException, HttpException, Injectable, Logger,
  NotFoundException, Optional, UnauthorizedException,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import type { PoolClient } from 'pg';
import { z } from 'zod';
import { DbService } from '../../db/db.service';
import { AppRegistryService } from '../app-store/services/app-registry.service';
import { AppActivationService } from '../app-store/services/app-activation.service';
import { AppAuditService } from '../app-store/services/app-audit.service';
import { AppConnectionBindingService } from '../app-store/services/app-connection-binding.service';
import { DynamicModuleLoader } from '../app-store/runtime/dynamic-module.loader';
import { CompanionServiceManager } from '../app-store/runtime/companion-service.manager';
import { createUserPrincipal } from '../app-store/runtime/invocation-principal';
import {
  assertAppCallable, assertHandlerDeclared, buildInvocation, getHandlerFunction,
} from '../app-store/runtime/handler-invocation';
import { ToolBridgeService } from '../../agent/tool-bridge/tool-bridge.service';
import { InboxCounts, InboxEventsService } from './inbox-events.service';
import {
  AppInboxClient, InboxActionRequest, InboxSendResult, InboxTaskRecord, InboxUpsertResult,
  INBOX_TERMINAL_STATUSES, inboxActionResultSchema, inboxMessageInputSchema, inboxTaskInputSchema,
} from './inbox.types';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const OPEN_STATUSES = ['pending', 'in_progress', 'waiting'];
const DEFAULT_ACTION_INPUT_MAX = 2000;
const LIST_LIMIT_MAX = 200;

const TASK_COLUMNS = `t.id, t.app_id AS "appId", t.task_ref AS "taskRef", t.version, t.assignee_id AS "assigneeId",
  t.kind, t.status, t.priority, t.title, t.due_at AS "dueAt", t.subject, t.summary_fields AS "summaryFields",
  t.deep_link AS "deepLink", t.quick_actions AS "quickActions", t.last_error AS "lastError",
  t.created_at AS "createdAt", t.updated_at AS "updatedAt", t.completed_at AS "completedAt"`;

type Queryable = Pick<DbService, 'query'> | PoolClient;

/** 任务列表与消息列表的条目：多带来源应用的名称，供卡片显示 */
export type InboxTaskItem = InboxTaskRecord & { appName: Record<string, string> | null };

export interface InboxMessageItem {
  id: string;
  appId: string;
  appName: Record<string, string> | null;
  category: string;
  priority: string;
  title: string;
  summary: string | null;
  subject: unknown;
  deepLink: unknown;
  expiresAt: string | null;
  readAt: string | null;
  createdAt: string;
}

const iso = (v: unknown): string | null => (v == null ? null : new Date(v as string).toISOString());

function rowToTask(r: any): InboxTaskRecord {
  return {
    id: r.id,
    appId: r.appId,
    taskRef: r.taskRef,
    version: Number(r.version),
    assigneeId: r.assigneeId,
    kind: r.kind,
    status: r.status,
    priority: r.priority,
    title: r.title,
    dueAt: iso(r.dueAt),
    subject: r.subject ?? null,
    summaryFields: r.summaryFields ?? [],
    deepLink: r.deepLink ?? null,
    quickActions: r.quickActions ?? [],
    lastError: r.lastError ?? null,
    createdAt: iso(r.createdAt)!,
    updatedAt: iso(r.updatedAt)!,
    completedAt: iso(r.completedAt),
  };
}

function parseInput<T extends z.ZodTypeAny>(schema: T, raw: unknown, what: string): z.output<T> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(i => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');
    throw new BadRequestException(`Invalid inbox ${what}: ${issues}`);
  }
  return parsed.data;
}

/**
 * 消息与待办中心（MC07，企业套件 T-P-08）。
 *
 * - 写入只经 ctx.inbox（应用声明 inbox:publish）：appId 由平台绑定，应用不能冒用；
 * - 任务以 (app_id, task_ref) 定位，version 只增不减，旧版本不覆盖新版本；消息按 (app_id, user_id, dedup_key) 去重；
 * - 快捷动作由办理人在见智中触发，平台以办理人主体调用应用的 inbox.actionHandler（检查与 invoke 通道相同），
 *   应用返回最新任务状态后更新记录；
 * - 每次写入向相关用户的 `user:{userId}` 房间推送 inbox:changed（只含计数与 id）。
 */
@Injectable()
export class InboxService {
  private readonly logger = new Logger(InboxService.name);
  /** 正在执行快捷动作的任务（同一任务不并发执行，防止重复点击） */
  private readonly running = new Set<string>();

  constructor(
    private readonly db: DbService,
    private readonly registry: AppRegistryService,
    private readonly loader: DynamicModuleLoader,
    private readonly activation: AppActivationService,
    private readonly companions: CompanionServiceManager,
    private readonly connectionBindings: AppConnectionBindingService,
    private readonly audit: AppAuditService,
    private readonly events: InboxEventsService,
    @Optional() private readonly moduleRef?: ModuleRef,
  ) {}

  /** 交给应用的 ctx.inbox：appId 固定为本应用 */
  clientFor(appId: string): AppInboxClient {
    return Object.freeze({
      sendMessage: (input: unknown) => this.sendMessage(appId, input),
      upsertTask: (input: unknown) => this.upsertTask(appId, input),
    }) as AppInboxClient;
  }

  // ── 写入（应用经 ctx.inbox） ──

  async sendMessage(appId: string, raw: unknown): Promise<InboxSendResult> {
    const input = parseInput(inboxMessageInputSchema, raw, 'message');
    const userIds = [...new Set(input.userIds)];
    await this.assertUsers(userIds);
    const { rows } = await this.db.query(
      `INSERT INTO jz_inbox_messages
         (app_id, user_id, category, priority, title, summary, subject, deep_link, dedup_key, expires_at)
       SELECT $1, u.user_id, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9, $10::timestamptz
       FROM unnest($2::text[]) AS u(user_id)
       ON CONFLICT ON CONSTRAINT uq_inbox_messages_dedup DO NOTHING
       RETURNING id, user_id AS "userId"`,
      [
        appId, userIds, input.category, input.priority, input.title, input.summary ?? null,
        input.subject ? JSON.stringify(input.subject) : null,
        input.deepLink ? JSON.stringify(input.deepLink) : null,
        input.dedupKey ?? null, input.expiresAt ? new Date(input.expiresAt) : null,
      ],
    );
    const byUser = new Map<string, string[]>();
    for (const r of rows) byUser.set(r.userId, [...(byUser.get(r.userId) ?? []), r.id]);
    await this.notify([...byUser.keys()], uid => ({ messageIds: byUser.get(uid) }));
    return { ids: rows.map((r: any) => r.id), deduplicated: userIds.length - rows.length };
  }

  async upsertTask(appId: string, raw: unknown): Promise<InboxUpsertResult> {
    const input = parseInput(inboxTaskInputSchema, raw, 'task');
    await this.assertUsers([input.assigneeId]);
    const terminal = INBOX_TERMINAL_STATUSES.has(input.status);
    const values = [
      appId, input.taskRef, input.version, input.assigneeId, input.kind, input.status, input.priority, input.title,
      input.dueAt ? new Date(input.dueAt) : null,
      input.subject ? JSON.stringify(input.subject) : null,
      JSON.stringify(input.summaryFields ?? []),
      input.deepLink ? JSON.stringify(input.deepLink) : null,
      JSON.stringify(input.quickActions ?? []),
      terminal,
    ];
    const outcome = await this.db.transaction(async client => {
      const current = await this.lockTask(client, appId, input.taskRef);
      if (current && input.version <= current.version) return { task: current, applied: false, previous: current };
      const { rows } = current
        ? await client.query(
            `UPDATE jz_inbox_tasks t SET version = $3, assignee_id = $4, kind = $5, status = $6, priority = $7, title = $8,
               due_at = $9, subject = $10, summary_fields = $11, deep_link = $12, quick_actions = $13,
               completed_at = CASE WHEN $14 THEN COALESCE(t.completed_at, now()) ELSE NULL END,
               updated_at = now()
             WHERE t.app_id = $1 AND t.task_ref = $2
             RETURNING ${TASK_COLUMNS}`,
            values,
          )
        : await client.query(
            `INSERT INTO jz_inbox_tasks AS t
               (app_id, task_ref, version, assignee_id, kind, status, priority, title,
                due_at, subject, summary_fields, deep_link, quick_actions, completed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, CASE WHEN $14 THEN now() ELSE NULL END)
             RETURNING ${TASK_COLUMNS}`,
            values,
          );
      return { task: rowToTask(rows[0]), applied: true, previous: current };
    });
    if (outcome.applied) {
      // 改派时原办理人也要刷新
      const users = [outcome.task.assigneeId];
      if (outcome.previous && outcome.previous.assigneeId !== outcome.task.assigneeId) users.push(outcome.previous.assigneeId);
      await this.notify(users, () => ({ taskIds: [outcome.task.id] }));
    }
    return { task: outcome.task, applied: outcome.applied };
  }

  // ── 读取与已读（当前用户） ──

  async counts(userId: string, db: Queryable = this.db): Promise<InboxCounts> {
    const { rows } = await db.query(
      `SELECT
         (SELECT count(*) FROM jz_inbox_tasks WHERE assignee_id = $1 AND status = ANY($2::text[]))::int AS "openTasks",
         (SELECT count(*) FROM jz_inbox_tasks WHERE assignee_id = $1 AND status = ANY($2::text[]) AND priority = 'urgent')::int AS "urgentTasks",
         (SELECT count(*) FROM jz_inbox_messages
           WHERE user_id = $1 AND read_at IS NULL AND (expires_at IS NULL OR expires_at > now()))::int AS "unreadMessages"`,
      [userId, OPEN_STATUSES],
    );
    const r = rows[0] ?? {};
    return { openTasks: Number(r.openTasks ?? 0), urgentTasks: Number(r.urgentTasks ?? 0), unreadMessages: Number(r.unreadMessages ?? 0) };
  }

  /** 待办（open：未终结，紧急在前、到期早的在前）或已办（done：最近完成的在前） */
  async listTasks(userId: string, state: 'open' | 'done' = 'open', limit = 50): Promise<InboxTaskItem[]> {
    const open = state !== 'done';
    const { rows } = await this.db.query(
      `SELECT ${TASK_COLUMNS}, a.name AS "appName"
       FROM jz_inbox_tasks t LEFT JOIN jz_installed_apps a ON a.app_id = t.app_id
       WHERE t.assignee_id = $1 AND (t.status = ANY($2::text[])) = $3
       ORDER BY ${open
         ? `CASE t.priority WHEN 'urgent' THEN 0 WHEN 'normal' THEN 1 ELSE 2 END, t.due_at ASC NULLS LAST, t.updated_at DESC`
         : `COALESCE(t.completed_at, t.updated_at) DESC`}
       LIMIT $4`,
      [userId, OPEN_STATUSES, open, clampLimit(limit)],
    );
    return rows.map((r: any) => ({ ...rowToTask(r), appName: r.appName ?? null }));
  }

  /** 消息（不含已过期的），最新的在前 */
  async listMessages(userId: string, unreadOnly = false, limit = 50): Promise<InboxMessageItem[]> {
    const { rows } = await this.db.query(
      `SELECT m.id, m.app_id AS "appId", a.name AS "appName", m.category, m.priority, m.title, m.summary, m.subject,
              m.deep_link AS "deepLink", m.expires_at AS "expiresAt", m.read_at AS "readAt", m.created_at AS "createdAt"
       FROM jz_inbox_messages m LEFT JOIN jz_installed_apps a ON a.app_id = m.app_id
       WHERE m.user_id = $1 AND (m.expires_at IS NULL OR m.expires_at > now()) AND ($2::boolean = FALSE OR m.read_at IS NULL)
       ORDER BY m.created_at DESC
       LIMIT $3`,
      [userId, unreadOnly, clampLimit(limit)],
    );
    return rows.map((r: any) => ({
      ...r, appName: r.appName ?? null, summary: r.summary ?? null, subject: r.subject ?? null, deepLink: r.deepLink ?? null,
      expiresAt: iso(r.expiresAt), readAt: iso(r.readAt), createdAt: iso(r.createdAt)!,
    }));
  }

  /** 标为已读：ids 只作用于本人的消息；all 为 true 时全部标为已读 */
  async markRead(userId: string, ids: unknown, all = false): Promise<{ updated: number; counts: InboxCounts }> {
    let updated = 0;
    if (all) {
      const r = await this.db.query(`UPDATE jz_inbox_messages SET read_at = now() WHERE user_id = $1 AND read_at IS NULL`, [userId]);
      updated = r.rowCount ?? 0;
    } else {
      const list = Array.isArray(ids) ? ids.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)).slice(0, 500) : [];
      if (list.length > 0) {
        const r = await this.db.query(
          `UPDATE jz_inbox_messages SET read_at = now() WHERE user_id = $1 AND id = ANY($2::uuid[]) AND read_at IS NULL`,
          [userId, list],
        );
        updated = r.rowCount ?? 0;
      }
    }
    const counts = await this.counts(userId);
    if (updated > 0) this.events.changed(userId, { counts });
    return { updated, counts };
  }

  // ── 快捷动作（办理人在见智中触发） ──

  async runAction(taskId: string, actionId: string, body: unknown, user: any) {
    if (!user?.id) throw new UnauthorizedException();
    if (!UUID_RE.test(taskId)) throw new NotFoundException(`Task ${taskId} not found`);
    const task = await this.findTask(taskId);
    if (!task) throw new NotFoundException(`Task ${taskId} not found`);
    if (task.assigneeId !== user.id) throw new ForbiddenException('只有办理人可以处理该待办');
    if (INBOX_TERMINAL_STATUSES.has(task.status)) throw new ConflictException(`待办已结束（${task.status}）`);
    const action = task.quickActions.find(a => a.id === actionId);
    if (!action) throw new NotFoundException(`Action ${actionId} not available for this task`);
    if (action.kind === 'open') throw new BadRequestException('「打开」类动作在界面中打开深链，不回调应用');

    const rawInput = (body as { input?: unknown } | undefined)?.input;
    if (rawInput !== undefined && rawInput !== null && typeof rawInput !== 'string') {
      throw new BadRequestException('input 必须是字符串');
    }
    const input = typeof rawInput === 'string' ? rawInput : '';
    const maxLength = action.input?.maxLength ?? DEFAULT_ACTION_INPUT_MAX;
    if (input.length > maxLength) throw new BadRequestException(`input 超过 ${maxLength} 字符`);
    if (action.input?.required && !input.trim()) throw new BadRequestException(`「${action.label}」需要填写${action.input.label ?? '内容'}`);

    if (this.running.has(task.id)) throw new ConflictException('该待办的上一个动作仍在处理');
    this.running.add(task.id);
    try {
      const app = await this.registry.findOne(task.appId);
      if (!app) throw new NotFoundException(`App ${task.appId} not found`);
      const handler = app.manifest?.inbox?.actionHandler;
      if (!handler) throw new NotFoundException(`App ${task.appId} does not declare inbox.actionHandler`);
      // 与 invoke 通道相同：授权到期 403、排空中 409、降级 503、白名单、模块中的方法
      const license = assertAppCallable(task.appId, app, {
        isDraining: id => this.activation.isDraining(id),
        isDegraded: id => this.companions.isDegraded(id),
      });
      assertHandlerDeclared(app, handler);
      const call = getHandlerFunction(this.loader.getModuleRef(task.appId), task.appId, handler);
      const principal = createUserPrincipal(user, `inbox-action:${task.appId}`);
      const invocation = buildInvocation(task.appId, app, principal, license, {
        toolBridge: () => this.toolBridge(),
        connections: (id, p) => this.connectionBindings.createClient(id, p),
      });
      const request: InboxActionRequest = {
        taskRef: task.taskRef, actionId: action.id, kind: action.kind, input,
        task: { version: task.version, status: task.status },
      };

      let raw: unknown;
      try {
        raw = await call(request, invocation);
      } catch (err: any) {
        await this.recordActionError(task, userFacingError(err));
        if (statusOf(err) === undefined || statusOf(err)! >= 500) {
          this.logger.warn(`inbox action ${action.id} on ${task.id} failed in app ${task.appId}: ${err?.message ?? err}`);
        }
        await this.auditAction(task, action, user.id, false);
        // 应用以 4xx 拒绝时把原因交给用户（应用可能抛带 status 的普通 Error）；其他错误原样抛出（500，不暴露细节）
        const status = statusOf(err);
        if (!(err instanceof HttpException) && status !== undefined && status >= 400 && status < 500) {
          throw new HttpException(userFacingError(err), status);
        }
        throw err;
      }
      const parsed = inboxActionResultSchema.safeParse(raw ?? {});
      if (!parsed.success) {
        const reason = `应用返回的结果无效：${parsed.error.issues.map(i => `${i.path.join('.')}: ${i.message}`).join('; ')}`;
        await this.recordActionError(task, reason);
        await this.auditAction(task, action, user.id, false);
        throw new BadGatewayException(reason);
      }

      let updated = task;
      if (parsed.data.task) {
        const merged = { ...taskToInput(task), ...parsed.data.task, taskRef: task.taskRef };
        updated = (await this.upsertTask(task.appId, merged)).task;
      }
      // 上次失败留下的原因在本次成功后清除（upsertTask 不改 last_error）
      if (task.lastError || updated.lastError) {
        await this.db.query(`UPDATE jz_inbox_tasks SET last_error = NULL WHERE id = $1`, [task.id]);
        updated = { ...updated, lastError: null };
      }
      await this.auditAction(task, action, user.id, true);
      return { ok: true, task: updated, ...(parsed.data.message ? { message: parsed.data.message } : {}) };
    } finally {
      this.running.delete(task.id);
    }
  }

  // ── 应用卸载 ──

  /** 应用卸载时删除它写入的消息与待办（投影只是副本；权威数据随应用处理） */
  async removeForApp(appId: string): Promise<{ messages: number; tasks: number }> {
    const m = await this.db.query(`DELETE FROM jz_inbox_messages WHERE app_id = $1 RETURNING user_id AS "userId"`, [appId]);
    const t = await this.db.query(`DELETE FROM jz_inbox_tasks WHERE app_id = $1 RETURNING assignee_id AS "userId"`, [appId]);
    const users = [...new Set([...m.rows, ...t.rows].map((r: any) => r.userId))];
    await this.notify(users, () => ({}));
    return { messages: m.rowCount ?? m.rows.length, tasks: t.rowCount ?? t.rows.length };
  }

  // ── 内部 ──

  private async findTask(taskId: string): Promise<InboxTaskRecord | null> {
    const { rows } = await this.db.query(`SELECT ${TASK_COLUMNS} FROM jz_inbox_tasks t WHERE t.id = $1`, [taskId]);
    return rows[0] ? rowToTask(rows[0]) : null;
  }

  private async lockTask(client: PoolClient, appId: string, taskRef: string): Promise<InboxTaskRecord | null> {
    const { rows } = await client.query(
      `SELECT ${TASK_COLUMNS} FROM jz_inbox_tasks t WHERE t.app_id = $1 AND t.task_ref = $2 FOR UPDATE`,
      [appId, taskRef],
    );
    return rows[0] ? rowToTask(rows[0]) : null;
  }

  /** 接收人与办理人必须是存在且未停用的用户 */
  private async assertUsers(userIds: string[]): Promise<void> {
    const { rows } = await this.db.query(
      `SELECT id FROM jz_users WHERE id = ANY($1::text[]) AND status <> 'disabled'`,
      [userIds],
    );
    const found = new Set(rows.map((r: any) => r.id));
    const missing = userIds.filter(id => !found.has(id));
    if (missing.length > 0) throw new BadRequestException(`Unknown or disabled users: ${missing.slice(0, 10).join(', ')}`);
  }

  private async notify(userIds: string[], extra: (userId: string) => { taskIds?: string[]; messageIds?: string[] }): Promise<void> {
    for (const userId of userIds) {
      try {
        this.events.changed(userId, { counts: await this.counts(userId), ...extra(userId) });
      } catch (err: any) {
        this.logger.warn(`inbox:changed for ${userId} failed: ${err?.message ?? err}`);
      }
    }
  }

  private async recordActionError(task: InboxTaskRecord, message: string): Promise<void> {
    try {
      await this.db.query(`UPDATE jz_inbox_tasks SET last_error = $2 WHERE id = $1`, [task.id, message.slice(0, 500)]);
      await this.notify([task.assigneeId], () => ({ taskIds: [task.id] }));
    } catch (err: any) {
      this.logger.warn(`inbox action error not recorded for ${task.id}: ${err?.message ?? err}`);
    }
  }

  /** 审计只记任务、动作与结果，不记用户填写的内容 */
  private async auditAction(task: InboxTaskRecord, action: { id: string; kind: string }, userId: string, ok: boolean): Promise<void> {
    await this.audit.log(task.appId, 'inbox_action', userId, {
      taskId: task.id, taskRef: task.taskRef, actionId: action.id, kind: action.kind, ok,
    });
  }

  private toolBridge(): ToolBridgeService | undefined {
    try {
      return this.moduleRef?.get(ToolBridgeService, { strict: false });
    } catch {
      return undefined;
    }
  }
}

const GENERIC_ACTION_ERROR = '应用处理失败，请稍后重试，或打开应用处理';

function statusOf(err: any): number | undefined {
  let status: unknown = err?.status ?? err?.statusCode;
  if (typeof err?.getStatus === 'function') {
    try { status = err.getStatus(); } catch { /* ignore */ }
  }
  return typeof status === 'number' && Number.isInteger(status) ? status : undefined;
}

/**
 * 记在待办上给办理人看的失败原因：应用以 4xx 拒绝（如职责分离、状态已变）时用它的消息；
 * 其他错误（应用缺陷、数据库错误等）只给通用说明，细节记在主台日志，不展示给用户。
 */
function userFacingError(err: any): string {
  const status = statusOf(err);
  const message = typeof err?.message === 'string' && err.message.trim() ? err.message : '';
  return status !== undefined && status >= 400 && status < 500 && message ? message : GENERIC_ACTION_ERROR;
}

function clampLimit(limit: unknown): number {
  const n = Math.floor(Number(limit));
  return Number.isFinite(n) && n > 0 ? Math.min(n, LIST_LIMIT_MAX) : 50;
}

/** 库中记录转回写入参数（快捷动作返回的部分字段与它合并后再写入） */
function taskToInput(t: InboxTaskRecord) {
  return {
    taskRef: t.taskRef,
    version: t.version,
    assigneeId: t.assigneeId,
    kind: t.kind,
    status: t.status,
    priority: t.priority,
    title: t.title,
    ...(t.dueAt ? { dueAt: t.dueAt } : {}),
    ...(t.subject ? { subject: t.subject } : {}),
    summaryFields: t.summaryFields,
    ...(t.deepLink ? { deepLink: t.deepLink } : {}),
    quickActions: t.quickActions,
  };
}
