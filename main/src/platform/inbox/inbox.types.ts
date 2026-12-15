/**
 * 消息与待办中心的写入契约（MC07，企业套件 T-P-08；对应第二层设计 §8.10 的 SuiteMessage、SuiteTask、QuickAction、DeepLink）。
 * 本文件只依赖 zod：AppContext、子进程上下文与 InboxService 共用，不引入服务依赖。
 */
import { z } from 'zod';

export const INBOX_PRIORITIES = ['urgent', 'normal', 'low'] as const;
export const INBOX_MESSAGE_CATEGORIES = ['task_assigned', 'approval_result', 'alert', 'project_event', 'system'] as const;
export const INBOX_TASK_KINDS = ['approval', 'input', 'review', 'exception', 'work_item'] as const;
export const INBOX_TASK_STATUSES = ['pending', 'in_progress', 'waiting', 'completed', 'cancelled', 'expired'] as const;
/** 终结状态：不能再执行快捷动作，不计入待办数 */
export const INBOX_TERMINAL_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'expired']);
/** 通过、驳回、退回、提交输入、已读、打开；open 只在前端打开深链，不回调应用 */
export const QUICK_ACTION_KINDS = ['approve', 'reject', 'return', 'submit', 'ack', 'open'] as const;

export const INBOX_MAX_RECIPIENTS = 200;
export const INBOX_MAX_QUICK_ACTIONS = 5;

const isoDate = z.string().max(40).refine(s => !Number.isNaN(Date.parse(s)), 'must be an ISO 8601 date-time');

/** 平台面板深链（MC06）：面板 id 与面板内路由 */
export const inboxDeepLinkSchema = z.object({
  panelId: z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
  // 与前端面板深链（web/src/lib/deep-link.ts MAX_DEEP_LINK_ROUTE_LENGTH）一致
  route: z.string().max(512).regex(/^\//, 'route must start with /').optional(),
  display: z.enum(['page', 'drawer', 'card']).optional(),
});

/** 关联对象引用（只用于显示与追溯，平台不解析） */
export const inboxSubjectSchema = z.object({
  type: z.string().min(1).max(100),
  id: z.string().min(1).max(200),
  label: z.string().max(200).optional(),
});

export const inboxQuickActionSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9_]{0,31}$/),
  label: z.string().min(1).max(40),
  kind: z.enum(QUICK_ACTION_KINDS),
  /** 简单输入（如驳回意见）；需要复杂输入的任务只给「打开」 */
  input: z.object({
    label: z.string().max(40).optional(),
    required: z.boolean().optional(),
    maxLength: z.number().int().min(1).max(2000).optional(),
  }).optional(),
  /** 执行前要求用户确认（审批类默认要求，由前端执行） */
  confirm: z.boolean().optional(),
  idempotent: z.boolean().optional(),
});

const quickActions = z.array(inboxQuickActionSchema).max(INBOX_MAX_QUICK_ACTIONS)
  .refine(list => new Set(list.map(a => a.id)).size === list.length, 'quick action ids must be unique');

/** ctx.inbox.sendMessage 的入参。appId 由平台填入，载荷中的其他字段被忽略 */
export const inboxMessageInputSchema = z.object({
  userIds: z.array(z.string().min(1).max(100)).min(1).max(INBOX_MAX_RECIPIENTS),
  category: z.enum(INBOX_MESSAGE_CATEGORIES),
  priority: z.enum(INBOX_PRIORITIES).default('normal'),
  title: z.string().min(1).max(200),
  /** 摘要，不含敏感明细（打开详情须经应用权限校验） */
  summary: z.string().max(1000).optional(),
  subject: inboxSubjectSchema.optional(),
  deepLink: inboxDeepLinkSchema.optional(),
  /** 同一应用、同一接收人、同一去重键只保留第一条 */
  dedupKey: z.string().min(1).max(200).optional(),
  expiresAt: isoDate.optional(),
});

/** 任务字段（不带缺省值；写入参数与快捷动作返回值在此基础上分别定义） */
const taskFields = {
  taskRef: z.string().min(1).max(200),
  /** 只增不减；不大于库中版本时忽略本次写入并返回当前记录 */
  version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** 办理人（改派时换成新办理人） */
  assigneeId: z.string().min(1).max(100),
  kind: z.enum(INBOX_TASK_KINDS),
  status: z.enum(INBOX_TASK_STATUSES),
  priority: z.enum(INBOX_PRIORITIES),
  title: z.string().min(1).max(200),
  dueAt: isoDate,
  subject: inboxSubjectSchema,
  /** 卡片上显示的少量键值 */
  summaryFields: z.array(z.object({ label: z.string().min(1).max(40), value: z.string().max(200) })).max(8),
  deepLink: inboxDeepLinkSchema,
  quickActions,
};

/** ctx.inbox.upsertTask 的入参：创建、更新、完成、取消、改派都用它，以 version 判定先后 */
export const inboxTaskInputSchema = z.object({
  ...taskFields,
  priority: taskFields.priority.default('normal'),
  dueAt: taskFields.dueAt.optional(),
  subject: taskFields.subject.optional(),
  summaryFields: taskFields.summaryFields.default([]),
  deepLink: taskFields.deepLink.optional(),
  quickActions: taskFields.quickActions.default([]),
});

export type InboxMessageInput = z.input<typeof inboxMessageInputSchema>;
export type InboxTaskInput = z.input<typeof inboxTaskInputSchema>;
export type InboxQuickAction = z.infer<typeof inboxQuickActionSchema>;

export interface InboxTaskRecord {
  id: string;
  appId: string;
  taskRef: string;
  version: number;
  assigneeId: string;
  kind: (typeof INBOX_TASK_KINDS)[number];
  status: (typeof INBOX_TASK_STATUSES)[number];
  priority: (typeof INBOX_PRIORITIES)[number];
  title: string;
  dueAt: string | null;
  subject: z.infer<typeof inboxSubjectSchema> | null;
  summaryFields: Array<{ label: string; value: string }>;
  deepLink: z.infer<typeof inboxDeepLinkSchema> | null;
  quickActions: InboxQuickAction[];
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface InboxSendResult {
  /** 新写入的消息 id（被去重的接收人不在其中） */
  ids: string[];
  deduplicated: number;
}

export interface InboxUpsertResult {
  task: InboxTaskRecord;
  /** false：version 不大于库中版本，未写入，task 为库中当前记录 */
  applied: boolean;
}

/** 应用侧 ctx.inbox（声明 platformCapabilities: inbox:publish 时注入；未注入为 undefined） */
export interface AppInboxClient {
  sendMessage(input: InboxMessageInput): Promise<InboxSendResult>;
  upsertTask(input: InboxTaskInput): Promise<InboxUpsertResult>;
}

/** 快捷动作回调（manifest.inbox.actionHandler）的请求体 */
export interface InboxActionRequest {
  taskRef: string;
  actionId: string;
  kind: InboxQuickAction['kind'];
  /** 用户在卡片上填写的简单输入（没有时为空串） */
  input: string;
  task: { version: number; status: InboxTaskRecord['status'] };
}

/**
 * 快捷动作回调的返回：task 为应用中任务的最新状态（至少带 version 与 status，其余字段不变时可省略），
 * 平台按 version 规则更新记录；省略 task 时记录不变（应用可另行调用 ctx.inbox.upsertTask）。
 */
export const inboxActionResultSchema = z.object({
  // 不带缺省值：省略的字段保持库中原值（taskRef 由平台填入，返回值中的被忽略）
  task: z.object(taskFields).omit({ taskRef: true }).partial().extend({
    version: taskFields.version,
    status: taskFields.status,
  }).optional(),
  /** 给用户看的结果说明（可选） */
  message: z.string().max(500).optional(),
}).passthrough();

/** 写入消息与待办的能力；声明后才注入 ctx.inbox */
export const INBOX_PUBLISH_CAPABILITY = 'inbox:publish';

export function hasInboxCapability(manifest: { platformCapabilities?: string[] } | null | undefined): boolean {
  return (manifest?.platformCapabilities ?? []).includes(INBOX_PUBLISH_CAPABILITY);
}
