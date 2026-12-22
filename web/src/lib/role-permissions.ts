/**
 * 设置「角色与权限」页的数据形状与纯函数（T-P-27）。
 * 按角色授权：平台权限写 jz_roles.permissions（PUT /api/roles/:id），
 * 应用权限按应用整体设置（PUT /api/app-store/roles/:roleId/grants/:appId）。
 */
import type { I18nText, InstalledAppLite, PermissionGroup, PermissionItemBase } from './app-permissions';

export interface RoleLite {
  id: string;
  name: string;
  description: string;
  permissions: string[];
  isSystem: boolean;
}

/** GET /api/permissions 的一项（平台权限字典） */
export interface PlatformPermDef { id: string; module: string; action: string; label: string }

/** GET /api/app-store/roles/:roleId/grants 的一项 */
export interface RoleAppGrant { appId: string; permissionId: string; level: 'user' | 'admin' }

export interface RolePermissionItem extends PermissionItemBase {
  default?: 'user' | 'admin' | 'none';
}

export const ADMIN_ROLE_ID = 'admin';
export const BUILTIN_ROLE_IDS: readonly string[] = ['admin', 'user'];

export const PLATFORM_MODULE_LABELS: Record<string, string> = { cw: 'AI员工', nav: '导航菜单', cfg: '设置面板分签' };

/** 进入设置面板的权限：没有它时设置面板分签（cfg:*）不生效，保存时剥离 */
export const NAV_SETTINGS = 'nav:settings';

export function isBuiltinRole(role: Pick<RoleLite, 'id' | 'isSystem'>): boolean {
  return role.isSystem || BUILTIN_ROLE_IDS.includes(role.id);
}

export interface PlatformGroup { module: string; label: string; items: PlatformPermDef[]; needsSettings: boolean }

/** 平台权限按模块分组（按字典中首次出现的顺序）；设置面板分签组标记 needsSettings */
export function platformGroups(defs: readonly PlatformPermDef[]): PlatformGroup[] {
  const groups: PlatformGroup[] = [];
  for (const def of defs) {
    let g = groups.find(x => x.module === def.module);
    if (!g) {
      g = { module: def.module, label: PLATFORM_MODULE_LABELS[def.module] ?? def.module, items: [], needsSettings: def.module === 'cfg' };
      groups.push(g);
    }
    g.items.push(def);
  }
  return groups;
}

/** 保存前整理平台权限：去重、去掉 sys:admin；没有 nav:settings 时剥离 cfg:* */
export function normalizePlatformDraft(perms: Iterable<string>): string[] {
  const set = new Set(perms);
  set.delete('sys:admin');
  if (!set.has(NAV_SETTINGS)) {
    for (const p of [...set]) if (p.startsWith('cfg:')) set.delete(p);
  }
  return [...set].sort();
}

export function grantsByApp(rows: readonly RoleAppGrant[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>();
  for (const r of rows) {
    const set = map.get(r.appId) ?? new Set<string>();
    set.add(r.permissionId);
    map.set(r.appId, set);
  }
  return map;
}

interface ManifestPermission {
  id: string;
  label?: I18nText;
  description?: I18nText;
  group?: string;
  default?: 'user' | 'admin' | 'none';
}

const GROUPS: readonly PermissionGroup[] = ['function', 'operation', 'scope', 'field', 'other'];

function declaredPermissions(app: InstalledAppLite): ManifestPermission[] {
  const list = Array.isArray(app.manifest?.permissions) ? app.manifest!.permissions! : [];
  const seen = new Set<string>();
  const out: ManifestPermission[] = [];
  for (const raw of list) {
    const p = raw as ManifestPermission;
    if (!p || typeof p.id !== 'string' || !p.id || seen.has(p.id)) continue;
    seen.add(p.id);
    out.push(p);
  }
  return out;
}

/**
 * 某应用的权限清单（供角色勾选）：manifest 声明的项按声明顺序；
 * 角色持有但已从 manifest 删除的项带 undeclared 排在最后（只能撤销）。
 */
export function manifestPermissionItems(app: InstalledAppLite, granted: ReadonlySet<string> = new Set()): RolePermissionItem[] {
  const declared = declaredPermissions(app);
  const ids = new Set(declared.map(p => p.id));
  const items: RolePermissionItem[] = declared.map(p => ({
    id: p.id,
    label: p.label ?? { zh: p.id },
    ...(p.description ? { description: p.description } : {}),
    group: (GROUPS.includes(p.group as PermissionGroup) ? p.group : 'other') as PermissionGroup,
    ...(p.default ? { default: p.default } : {}),
  }));
  const stale = [...granted].filter(id => !ids.has(id)).sort();
  for (const id of stale) items.push({ id, label: { zh: id }, group: 'other', undeclared: true });
  return items;
}

/** 角色在某应用上已授予的、仍在 manifest 中声明的权限项数 */
export function grantedDeclaredCount(app: InstalledAppLite, granted: ReadonlySet<string> | undefined): number {
  if (!granted || granted.size === 0) return 0;
  return declaredPermissions(app).filter(p => granted.has(p.id)).length;
}

export function diffSets(before: ReadonlySet<string>, after: ReadonlySet<string>): { added: string[]; removed: string[] } {
  return {
    added: [...after].filter(x => !before.has(x)).sort(),
    removed: [...before].filter(x => !after.has(x)).sort(),
  };
}

export function setsEqual(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

/** 复制角色的默认名称：「X 副本」，重名时加序号 */
export function copyRoleName(name: string, existing: readonly string[]): string {
  const taken = new Set(existing);
  const base = `${name} 副本`;
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) {
    if (!taken.has(`${base} ${i}`)) return `${base} ${i}`;
  }
}
