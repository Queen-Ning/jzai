/**
 * 消息与待办中心（MC07，企业套件 T-P-09）前端的类型与纯函数。
 * 接口见 main/src/platform/inbox/inbox.controller.ts；本文件不依赖 React，供 useInbox、组件与单测共用。
 */

export type InboxPriority = 'urgent' | 'normal' | 'low';
export type InboxTaskStatus = 'pending' | 'in_progress' | 'waiting' | 'completed' | 'cancelled' | 'expired';
export type InboxTaskKind = 'approval' | 'input' | 'review' | 'exception' | 'work_item';
export type QuickActionKind = 'approve' | 'reject' | 'return' | 'submit' | 'ack' | 'open';
export type InboxView = 'tasks' | 'messages' | 'done';

/** GET /api/inbox/summary 与 inbox:changed 中的计数 */
export interface InboxCounts {
  openTasks: number;
  urgentTasks: number;
  unreadMessages: number;
}

export const EMPTY_COUNTS: InboxCounts = Object.freeze({ openTasks: 0, urgentTasks: 0, unreadMessages: 0 });

/** 应用写入的深链（MC06 面板 id 与面板内路由）；display 目前一律按整页打开 */
export interface InboxDeepLink {
  panelId: string;
  route?: string;
  display?: 'page' | 'drawer' | 'card';
}

export interface InboxQuickAction {
  id: string;
  label: string;
  kind: QuickActionKind;
  input?: { label?: string; required?: boolean; maxLength?: number };
  confirm?: boolean;
  idempotent?: boolean;
}

export type AppName = Record<string, string> | null;

export interface InboxTask {
  id: string;
  appId: string;
  appName: AppName;
  taskRef: string;
  version: number;
  assigneeId: string;
  kind: InboxTaskKind;
  status: InboxTaskStatus;
  priority: InboxPriority;
  title: string;
  dueAt: string | null;
  subject: { type: string; id: string; label?: string } | null;
  summaryFields: Array<{ label: string; value: string }>;
  deepLink: InboxDeepLink | null;
  quickActions: InboxQuickAction[];
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface InboxMessage {
  id: string;
  appId: string;
  appName: AppName;
  category: string;
  priority: InboxPriority | string;
  title: string;
  summary: string | null;
  subject: { type: string; id: string; label?: string } | null;
  deepLink: InboxDeepLink | null;
  expiresAt: string | null;
  readAt: string | null;
  createdAt: string;
}

export const TERMINAL_TASK_STATUSES: ReadonlySet<string> = new Set(['completed', 'cancelled', 'expired']);

export const PRIORITY_LABEL: Record<string, string> = { urgent: '紧急', normal: '普通', low: '低' };
export const TASK_KIND_LABEL: Record<string, string> = {
  approval: '审批', input: '补充信息', review: '复核', exception: '异常', work_item: '工作项',
};
export const TASK_STATUS_LABEL: Record<string, string> = {
  pending: '待处理', in_progress: '处理中', waiting: '等待他人',
  completed: '已完成', cancelled: '已取消', expired: '已过期',
};
export const MESSAGE_CATEGORY_LABEL: Record<string, string> = {
  task_assigned: '任务分派', approval_result: '审批结果', alert: '预警', project_event: '项目事件', system: '系统',
};

/** 动作失败且服务端没有给出可读原因时的说明（与主台记在待办上的通用说明一致） */
export const GENERIC_ACTION_ERROR = '应用处理失败，请稍后重试，或打开应用处理';

// ── 计数 ──

const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/** 校验服务端返回或推送中的计数；不完整时返回 null */
export function parseCounts(raw: unknown): InboxCounts | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!isCount(r.openTasks) || !isCount(r.urgentTasks) || !isCount(r.unreadMessages)) return null;
  return { openTasks: r.openTasks, urgentTasks: r.urgentTasks, unreadMessages: r.unreadMessages };
}

/**
 * 合并 inbox:changed 推送中的计数：推送带的是服务端写入后的最新值，直接取用；
 * 载荷无效时保持原值。没有变化时返回原对象，避免无谓的重渲染。
 */
export function mergeCounts(current: InboxCounts, payload: unknown): InboxCounts {
  const next = parseCounts((payload as { counts?: unknown } | null | undefined)?.counts);
  if (!next) return current;
  return sameCounts(current, next) ? current : next;
}

export function sameCounts(a: InboxCounts, b: InboxCounts): boolean {
  return a.openTasks === b.openTasks && a.urgentTasks === b.urgentTasks && a.unreadMessages === b.unreadMessages;
}

/** 铃铛上的数字：未结束的待办加未读消息 */
export function badgeCount(c: InboxCounts): number {
  return c.openTasks + c.unreadMessages;
}

export function badgeText(n: number): string {
  return n > 99 ? '99+' : String(n);
}

/** 铃铛的悬停说明 */
export function bellTitle(c: InboxCounts): string {
  const urgent = c.urgentTasks > 0 ? `（紧急 ${c.urgentTasks}）` : '';
  return `消息与待办：待办 ${c.openTasks}${urgent}，未读消息 ${c.unreadMessages}`;
}

// ── 排序与列表更新 ──

const PRIORITY_RANK: Record<string, number> = { urgent: 0, normal: 1, low: 2 };
const rank = (p: string) => PRIORITY_RANK[p] ?? 1;
const time = (iso: string | null | undefined) => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isNaN(t) ? null : t;
};

/** 待办排序（与服务端一致）：紧急在前；到期早的在前，没有到期时间的在后；再按最近更新 */
export function sortOpenTasks<T extends Pick<InboxTask, 'priority' | 'dueAt' | 'updatedAt'>>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => {
    const p = rank(a.priority) - rank(b.priority);
    if (p !== 0) return p;
    const da = time(a.dueAt);
    const db = time(b.dueAt);
    if (da !== db) {
      if (da === null) return 1;
      if (db === null) return -1;
      return da - db;
    }
    return (time(b.updatedAt) ?? 0) - (time(a.updatedAt) ?? 0);
  });
}

/** 已办排序：最近结束的在前 */
export function sortDoneTasks<T extends Pick<InboxTask, 'completedAt' | 'updatedAt'>>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => (time(b.completedAt ?? b.updatedAt) ?? 0) - (time(a.completedAt ?? a.updatedAt) ?? 0));
}

/** 消息排序：最新的在前 */
export function sortMessages<T extends Pick<InboxMessage, 'createdAt'>>(list: readonly T[]): T[] {
  return [...list].sort((a, b) => (time(b.createdAt) ?? 0) - (time(a.createdAt) ?? 0));
}

export function isOpenTask(t: Pick<InboxTask, 'status'>): boolean {
  return !TERMINAL_TASK_STATUSES.has(t.status);
}

/**
 * 快捷动作成功后更新待办列表：任务已结束或改派给别人时移出，否则替换并重新排序。
 * 应用返回的记录不带 appName，沿用原条目的。
 */
export function applyTaskUpdate(list: readonly InboxTask[], updated: Omit<InboxTask, 'appName'> & { appName?: AppName }): InboxTask[] {
  const prev = list.find(t => t.id === updated.id);
  if (!prev) return [...list];
  const rest = list.filter(t => t.id !== updated.id);
  if (!isOpenTask(updated) || updated.assigneeId !== prev.assigneeId) return rest;
  return sortOpenTasks([...rest, { ...updated, appName: updated.appName ?? prev.appName }]);
}

/** 标为已读后更新消息列表（ids 为 null 表示全部） */
export function markMessagesRead(list: readonly InboxMessage[], ids: readonly string[] | null, readAt: string): InboxMessage[] {
  const set = ids ? new Set(ids) : null;
  return list.map(m => (m.readAt || (set && !set.has(m.id)) ? m : { ...m, readAt }));
}

// ── 卡片 ──

const PANEL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** 与面板深链（lib/deep-link.ts）的路由上限一致 */
const MAX_ROUTE_LENGTH = 512;

/** 可打开的深链；面板 id 或路由不合规时返回 null（不显示「打开」） */
export function openTargetOf(link: InboxDeepLink | null | undefined): { panelId: string; route: string | null } | null {
  if (!link || typeof link.panelId !== 'string' || !PANEL_ID_RE.test(link.panelId)) return null;
  const route = typeof link.route === 'string' && link.route.startsWith('/') && link.route.length <= MAX_ROUTE_LENGTH
    ? link.route
    : null;
  return { panelId: link.panelId, route };
}

/** 卡片上回调应用的动作（open 类只打开深链，不在此列） */
export function callableActions(task: Pick<InboxTask, 'quickActions'>): InboxQuickAction[] {
  return (task.quickActions ?? []).filter(a => a.kind !== 'open');
}

/** 「打开」按钮的文字：应用声明了 open 类动作时用它的名称；没有深链时返回 null */
export function openActionLabel(task: Pick<InboxTask, 'quickActions' | 'deepLink'>): string | null {
  if (!openTargetOf(task.deepLink)) return null;
  return (task.quickActions ?? []).find(a => a.kind === 'open')?.label || '打开';
}

/**
 * 执行前是否弹确认：按应用声明（confirm）；未声明时审批类动作（通过、驳回、退回）默认确认（第二层 §8.10）。
 */
export function needsConfirm(action: Pick<InboxQuickAction, 'kind' | 'confirm'>): boolean {
  if (action.kind === 'open') return false;
  if (typeof action.confirm === 'boolean') return action.confirm;
  return action.kind === 'approve' || action.kind === 'reject' || action.kind === 'return';
}

/** 输入框的校验结果：null 表示可以提交 */
export function inputProblem(action: Pick<InboxQuickAction, 'label' | 'input'>, value: string): string | null {
  const spec = action.input;
  if (!spec) return null;
  if (spec.required && !value.trim()) return `「${action.label}」需要填写${spec.label ?? '内容'}`;
  const max = spec.maxLength ?? 2000;
  if (value.length > max) return `不能超过 ${max} 个字`;
  return null;
}

/**
 * 动作失败时显示给用户的原因。4xx 与 502（应用返回的结果无效）用服务端的消息；
 * 其他 5xx 只给通用说明（服务端不暴露细节）；网络错误时 status 为 0。
 */
export function actionErrorText(status: number, body: unknown): string {
  if (status === 0) return '网络错误，请稍后重试';
  const raw = (body as { message?: unknown } | null | undefined)?.message;
  const message = Array.isArray(raw)
    ? raw.filter(x => typeof x === 'string').join('；')
    : typeof raw === 'string' ? raw : '';
  if ((status >= 400 && status < 500) || status === 502) return message.trim() || `请求失败（${status}）`;
  return GENERIC_ACTION_ERROR;
}

/** 应用名：按界面语言取值，缺失时回退到中文、英文、应用号 */
export function appLabel(name: AppName, appId: string, locale: string): string {
  const lang = locale.startsWith('zh') ? 'zh' : 'en';
  return name?.[lang] || name?.zh || name?.en || appId;
}

const pad = (n: number) => String(n).padStart(2, '0');
const sameDay = (a: Date, b: Date) =>
  a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

/** 到期说明：已逾期、今天 HH:mm 到期、明天 HH:mm 到期、M月D日到期（跨年带年份） */
export function formatDue(dueAt: string | null | undefined, now: Date = new Date()): { text: string; overdue: boolean } | null {
  const t = time(dueAt);
  if (t === null) return null;
  const d = new Date(t);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (t <= now.getTime()) return { text: '已逾期', overdue: true };
  if (sameDay(d, now)) return { text: `今天 ${hm} 到期`, overdue: false };
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  if (sameDay(d, tomorrow)) return { text: `明天 ${hm} 到期`, overdue: false };
  const day = `${d.getMonth() + 1}月${d.getDate()}日`;
  return { text: `${d.getFullYear() === now.getFullYear() ? day : `${d.getFullYear()}年${day}`}到期`, overdue: false };
}

/** 列表中的时间：刚刚、N 分钟前、今天 HH:mm、昨天 HH:mm、M月D日（跨年带年份） */
export function formatTime(iso: string | null | undefined, now: Date = new Date()): string {
  const t = time(iso);
  if (t === null) return '';
  const diff = now.getTime() - t;
  if (diff < 60_000 && diff > -60_000) return '刚刚';
  if (diff > 0 && diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  const d = new Date(t);
  const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (sameDay(d, now)) return `今天 ${hm}`;
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (sameDay(d, yesterday)) return `昨天 ${hm}`;
  const day = `${d.getMonth() + 1}月${d.getDate()}日`;
  return d.getFullYear() === now.getFullYear() ? day : `${d.getFullYear()}年${day}`;
}
