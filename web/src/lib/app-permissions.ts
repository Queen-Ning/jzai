/**
 * 设置「应用权限」页的数据形状与纯函数（MC12，T-P-20）。
 * 数据来自 GET /api/app-store/apps、GET /api/app-store/apps/:appId/grants/summary 与
 * GET /api/authz/app/:appId/subjects；授权写入逐项调用 POST /api/app-store/apps/:appId/grants。
 */

export type PermissionGroup = 'function' | 'operation' | 'scope' | 'field' | 'other';
export type GrantTargetType = 'user' | 'role' | 'department';

export const PERMISSION_GROUP_ORDER: readonly PermissionGroup[] = ['function', 'operation', 'scope', 'field', 'other'];

export const PERMISSION_GROUP_LABELS: Record<PermissionGroup, string> = {
  function: '功能',
  operation: '操作（含审批与联动调整）',
  scope: '数据范围',
  field: '字段',
  other: '其他',
};

export const TARGET_TYPE_LABELS: Record<GrantTargetType, string> = { user: '用户', role: '角色', department: '部门' };

/** 权限项较多时分组默认折叠（搜索时展开匹配的分组） */
export const COLLAPSE_THRESHOLD = 60;

export interface I18nText { zh?: string; en?: string }

export interface GrantTargetRef {
  id: string;
  /** 为空表示对象已删除 */
  name: string | null;
  level: 'user' | 'admin';
}

export interface PermissionGrantSummary {
  id: string;
  label: I18nText;
  description?: I18nText;
  group: PermissionGroup;
  default?: 'user' | 'admin' | 'none';
  /** 已从 manifest 删除但仍有授权记录：只能撤销，不能授予 */
  undeclared?: boolean;
  users: GrantTargetRef[];
  roles: GrantTargetRef[];
  departments: GrantTargetRef[];
}

export interface InstalledAppLite {
  appId: string;
  name?: I18nText | null;
  version?: string;
  status?: string;
  manifest?: { tags?: unknown; permissions?: unknown[] } | null;
}

export interface AppTreeNode {
  app: InstalledAppLite;
  /** 由本应用托管的应用（manifest.tags 含 hosted-by:{本应用}） */
  hosted: InstalledAppLite[];
  /** 本应用是托管应用，但宿主未安装 */
  orphanHostId?: string;
}

export interface SubjectOption { id: string; name?: string | null; username?: string | null }
export interface Subjects { users: SubjectOption[]; roles: SubjectOption[]; departments: SubjectOption[] }

const HOSTED_BY = 'hosted-by:';

const lang = (locale: string): 'zh' | 'en' => (locale.startsWith('zh') ? 'zh' : 'en');

export function i18nText(text: I18nText | null | undefined, locale: string, fallback = ''): string {
  return text?.[lang(locale)] || text?.zh || text?.en || fallback;
}

export function appName(app: InstalledAppLite, locale = 'zh'): string {
  return i18nText(app.name, locale, app.appId);
}

/** manifest.tags 中第一个 hosted-by:X 的 X */
export function hostOf(app: InstalledAppLite): string | undefined {
  const tags = app.manifest?.tags;
  if (!Array.isArray(tags)) return undefined;
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.startsWith(HOSTED_BY) && tag.length > HOSTED_BY.length) return tag.slice(HOSTED_BY.length);
  }
  return undefined;
}

export function permissionCount(app: InstalledAppLite): number {
  return Array.isArray(app.manifest?.permissions) ? app.manifest!.permissions!.length : 0;
}

/** 左侧应用列表：托管应用放在宿主下面；宿主未安装的托管应用单独列出并标明 */
export function buildAppTree(apps: InstalledAppLite[], locale = 'zh'): AppTreeNode[] {
  const present = new Set(apps.map(a => a.appId));
  const byName = (x: InstalledAppLite, y: InstalledAppLite) => appName(x, locale).localeCompare(appName(y, locale), 'zh');
  const hostedBy = new Map<string, InstalledAppLite[]>();
  const nodes: AppTreeNode[] = [];
  for (const app of apps) {
    const host = hostOf(app);
    if (host && host !== app.appId && present.has(host)) {
      hostedBy.set(host, [...(hostedBy.get(host) ?? []), app]);
    }
  }
  for (const app of [...apps].sort(byName)) {
    const host = hostOf(app);
    if (host && host !== app.appId && present.has(host)) continue;
    nodes.push({
      app,
      hosted: (hostedBy.get(app.appId) ?? []).sort(byName),
      ...(host && host !== app.appId ? { orphanHostId: host } : {}),
    });
  }
  return nodes;
}

/** 分组、搜索用到的权限项字段（应用权限页的汇总项与角色权限页的清单项都满足） */
export type PermissionItemBase = Pick<PermissionGrantSummary, 'id' | 'label' | 'description' | 'group' | 'undeclared'>;

export function matchesPermission(p: PermissionItemBase, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [p.id, p.label?.zh, p.label?.en, p.description?.zh, p.description?.en]
    .some(s => typeof s === 'string' && s.toLowerCase().includes(q));
}

export type PermissionGroupKey = PermissionGroup | 'undeclared';

export interface PermissionGroupView<T extends PermissionItemBase = PermissionGrantSummary> {
  group: PermissionGroupKey;
  label: string;
  items: T[];
}

export const UNDECLARED_GROUP_LABEL = '已从清单删除（仍有授权记录，只能撤销）';

/** 按固定顺序分组并按搜索词过滤；已从清单删除的项单独一组排在最后；没有项的分组不返回；组内保持后端给出的顺序 */
export function groupPermissions<T extends PermissionItemBase>(perms: T[], query = ''): PermissionGroupView<T>[] {
  const views: PermissionGroupView<T>[] = [];
  const visible = perms.filter(p => matchesPermission(p, query));
  for (const group of PERMISSION_GROUP_ORDER) {
    const items = visible.filter(p => !p.undeclared && (PERMISSION_GROUP_ORDER.includes(p.group) ? p.group : 'other') === group);
    if (items.length > 0) views.push({ group, label: PERMISSION_GROUP_LABELS[group], items });
  }
  const stale = visible.filter(p => p.undeclared);
  if (stale.length > 0) views.push({ group: 'undeclared', label: UNDECLARED_GROUP_LABEL, items: stale });
  return views;
}

/** 某权限项已授权对象的总数 */
export function grantedCount(p: PermissionGrantSummary): number {
  return p.users.length + p.roles.length + p.departments.length;
}

export function holdsPermission(p: PermissionGrantSummary, targetType: GrantTargetType, targetId: string): boolean {
  const list = targetType === 'user' ? p.users : targetType === 'role' ? p.roles : p.departments;
  return list.some(t => t.id === targetId);
}

export function subjectOptions(subjects: Subjects | null, targetType: GrantTargetType): Array<{ id: string; label: string }> {
  const list = !subjects ? [] : targetType === 'user' ? subjects.users : targetType === 'role' ? subjects.roles : subjects.departments;
  return list.map(s => ({
    id: s.id,
    label: targetType === 'user' && s.username && s.name && s.name !== s.username ? `${s.name}（${s.username}）` : (s.name || s.username || s.id),
  }));
}

export interface BatchResult<T> {
  succeeded: T[];
  failed: Array<{ item: T; error: string }>;
}

/** 逐项执行（批量授予：一项失败不影响其他项），返回成功与失败的项 */
export async function runSequential<T>(items: readonly T[], fn: (item: T) => Promise<unknown>): Promise<BatchResult<T>> {
  const result: BatchResult<T> = { succeeded: [], failed: [] };
  for (const item of items) {
    try {
      await fn(item);
      result.succeeded.push(item);
    } catch (err) {
      result.failed.push({ item, error: err instanceof Error ? err.message : String(err) });
    }
  }
  return result;
}
