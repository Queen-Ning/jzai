'use client';

/**
 * 设置 →「角色与权限」（T-P-27）：合并原「用户与组织 → 角色权限」与「应用权限」，按角色授权。
 * 左侧角色列表（新建、编辑、复制为新角色、删除）；右侧两个页签：
 * - 平台权限：AI员工、导航菜单、设置面板分签（写 jz_roles.permissions，需 cfg:users）；
 * - 应用权限：逐个见智应用勾选权限项，保存时按应用整体设置（需 cfg:appPerms），可从其他角色复制。
 * 「按应用查看」保留原应用权限页，用于查看全部授权对象以及给用户、部门授权。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import { api } from '@/lib/api-client';
import { confirmDialog } from '@/components/AppDialog';
import AppPermissionsPanel from './AppPermissionsPanel';
import {
  COLLAPSE_THRESHOLD, appName, buildAppTree, groupPermissions, i18nText, permissionCount,
  type InstalledAppLite, type PermissionGroupKey,
} from '@/lib/app-permissions';
import {
  ADMIN_ROLE_ID, NAV_SETTINGS, copyRoleName, diffSets, grantedDeclaredCount, grantsByApp, isBuiltinRole,
  manifestPermissionItems, normalizePlatformDraft, platformGroups, setsEqual,
  type PlatformPermDef, type RoleAppGrant, type RoleLite,
} from '@/lib/role-permissions';

type View = 'roles' | 'apps';
type RoleTab = 'platform' | 'apps';
type Notice = { kind: 'ok' | 'err'; text: string } | null;
type DialogState =
  | { kind: 'create' }
  | { kind: 'edit'; role: RoleLite }
  | { kind: 'copy'; role: RoleLite }
  | { kind: 'copyFrom'; role: RoleLite }
  | null;

const EMPTY: ReadonlySet<string> = new Set();
const rolePath = (roleId: string) => `/api/app-store/roles/${encodeURIComponent(roleId)}/grants`;
const errText = (e: unknown) => (e instanceof Error ? e.message : String(e));

interface GrantsState { roleId: string; map: Map<string, Set<string>> | null; error: string }

/** 读取角色在全部应用上的授权；不抛错，失败时带 error */
async function fetchRoleGrants(roleId: string): Promise<GrantsState> {
  try {
    const rows = await api.get<RoleAppGrant[]>(rolePath(roleId));
    return { roleId, map: grantsByApp(Array.isArray(rows) ? rows : []), error: '' };
  } catch (e) {
    return { roleId, map: null, error: errText(e) };
  }
}

interface RolesState { roles: RoleLite[]; defs: PlatformPermDef[]; error: string }

async function fetchRoles(): Promise<RolesState | { error: string }> {
  try {
    const [r, p] = await Promise.all([
      api.get<RoleLite[]>('/api/roles'),
      api.get<PlatformPermDef[]>('/api/permissions'),
    ]);
    return { roles: Array.isArray(r) ? r : [], defs: Array.isArray(p) ? p : [], error: '' };
  } catch (e) {
    return { error: errText(e) };
  }
}

export default function RolePermissionsPanel({ canPlatform, canApps }: { canPlatform: boolean; canApps: boolean }) {
  const { locale } = useI18n();
  const [view, setView] = useState<View>('roles');
  const [roles, setRoles] = useState<RoleLite[]>([]);
  const [defs, setDefs] = useState<PlatformPermDef[]>([]);
  const [loadError, setLoadError] = useState('');
  const [selectedRoleId, setSelectedRoleId] = useState<string | null>(null);
  const [tab, setTab] = useState<RoleTab>(canPlatform ? 'platform' : 'apps');
  const [notice, setNotice] = useState<Notice>(null);
  const [dialog, setDialog] = useState<DialogState>(null);
  const [busy, setBusy] = useState(false);

  // 平台权限：草稿记下它基于的角色权限（key），角色切换或保存后自动回到已保存状态
  const [platformEdit, setPlatformEdit] = useState<{ key: string; set: Set<string> } | null>(null);

  // 应用权限
  const [apps, setApps] = useState<InstalledAppLite[]>([]);
  const [appsError, setAppsError] = useState('');
  const [grantsState, setGrantsState] = useState<GrantsState | null>(null);
  const [selectedAppId, setSelectedAppId] = useState<string | null>(null);
  // 应用权限草稿：记下它基于的角色、应用与已保存集合，任何一个变化即作废
  const [appEdit, setAppEdit] = useState<{ roleId: string; appId: string; base: ReadonlySet<string>; set: Set<string> } | null>(null);
  const [openHosts, setOpenHosts] = useState<Set<string>>(new Set());
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<PermissionGroupKey>>(new Set());

  const role = roles.find(r => r.id === selectedRoleId) ?? null;
  const builtin = role ? isBuiltinRole(role) : false;
  const isAdminRole = role?.id === ADMIN_ROLE_ID;
  const platformReadOnly = !canPlatform || builtin;

  const applyRoles = useCallback((res: RolesState | { error: string }, selectId?: string) => {
    if (!('roles' in res)) {
      setLoadError(res.error);
      return;
    }
    setRoles(res.roles);
    setDefs(res.defs);
    setLoadError('');
    setSelectedRoleId(prev => {
      const want = selectId ?? prev;
      return want && res.roles.some(x => x.id === want) ? want : (res.roles[0]?.id ?? null);
    });
  }, []);

  const loadRoles = useCallback(async (selectId?: string) => {
    applyRoles(await fetchRoles(), selectId);
  }, [applyRoles]);

  const loadRoleGrants = useCallback(async (roleId: string) => {
    setGrantsState(await fetchRoleGrants(roleId));
  }, []);

  useEffect(() => {
    let alive = true;
    fetchRoles().then(res => { if (alive) applyRoles(res); });
    return () => { alive = false; };
  }, [applyRoles]);

  useEffect(() => {
    if (!canApps) return;
    let alive = true;
    api.get<InstalledAppLite[]>('/api/app-store/apps')
      .then(list => { if (alive) setApps(Array.isArray(list) ? list : []); })
      .catch((e: Error) => { if (alive) setAppsError(e.message); });
    return () => { alive = false; };
  }, [canApps]);

  useEffect(() => {
    if (!canApps || !selectedRoleId) return;
    let alive = true;
    fetchRoleGrants(selectedRoleId).then(st => { if (alive) setGrantsState(st); });
    return () => { alive = false; };
  }, [canApps, selectedRoleId]);

  const roleGrants = grantsState && grantsState.roleId === selectedRoleId ? grantsState.map : null;
  const grantsError = grantsState && grantsState.roleId === selectedRoleId ? grantsState.error : '';

  const rolePermsKey = role ? `${role.id}|${role.permissions.join(',')}` : '';
  const platformDraft = useMemo(
    () => (platformEdit && platformEdit.key === rolePermsKey ? platformEdit.set : new Set(role?.permissions ?? [])),
    [platformEdit, rolePermsKey, role],
  );

  const savedApp = (selectedAppId && roleGrants?.get(selectedAppId)) || EMPTY;
  const appEditValid = (e: typeof appEdit): e is NonNullable<typeof appEdit> =>
    !!e && e.roleId === selectedRoleId && e.appId === selectedAppId && e.base === savedApp;
  const appDraft = useMemo(
    () => (appEdit && appEdit.roleId === selectedRoleId && appEdit.appId === selectedAppId && appEdit.base === savedApp ? appEdit.set : new Set(savedApp)),
    [appEdit, selectedRoleId, selectedAppId, savedApp],
  );

  const savedPlatform = useMemo(() => new Set(normalizePlatformDraft(role?.permissions ?? [])), [role]);
  const platformDirty = !!role && !platformReadOnly && !setsEqual(new Set(normalizePlatformDraft(platformDraft)), savedPlatform);
  const appDirty = !!selectedAppId && !!roleGrants && !setsEqual(appDraft, savedApp);
  const dirty = platformDirty || appDirty;

  const discardOk = async () => !dirty || confirmDialog('有未保存的修改，放弃这些修改？', { confirmText: '放弃修改', danger: true });

  const selectRole = async (id: string) => {
    if (id === selectedRoleId) return;
    if (!(await discardOk())) return;
    setNotice(null);
    setSelectedRoleId(id);
  };

  const selectApp = async (appId: string) => {
    if (appId === selectedAppId) return;
    if (appDirty && !(await confirmDialog('当前应用有未保存的修改，放弃这些修改？', { confirmText: '放弃修改', danger: true }))) return;
    setSelectedAppId(appId);
    setQuery('');
    const app = apps.find(a => a.appId === appId);
    const count = app ? permissionCount(app) : 0;
    setExpanded(count <= COLLAPSE_THRESHOLD ? new Set(['function', 'operation', 'scope', 'field', 'other', 'undeclared']) : new Set());
  };

  const switchView = async (v: View) => {
    if (v === view) return;
    if (!(await discardOk())) return;
    setView(v);
    if (v === 'roles' && selectedRoleId && canApps) void loadRoleGrants(selectedRoleId);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setNotice({ kind: 'err', text: errText(e) });
    } finally {
      setBusy(false);
    }
  };

  // ---------------- 角色操作 ----------------

  const createRole = (name: string, description: string, baseRoleId: string) => run(async () => {
    const base = roles.find(r => r.id === baseRoleId);
    const editable = new Set(defs.map(d => d.id));
    const permissions = normalizePlatformDraft((base?.permissions ?? []).filter(p => editable.has(p)));
    const created = await api.post<RoleLite>('/api/roles', { name, description, permissions, baseRoleId });
    setDialog(null);
    setTab('platform');
    await loadRoles(created?.id);
    setNotice({ kind: 'ok', text: `已新建角色「${name}」，可在下方调整平台权限与应用权限` });
  });

  const editRole = (target: RoleLite, name: string, description: string) => run(async () => {
    await api.put(`/api/roles/${encodeURIComponent(target.id)}`, { name, description });
    setDialog(null);
    await loadRoles(target.id);
    setNotice({ kind: 'ok', text: '已保存角色名称与说明' });
  });

  const copyRole = (source: RoleLite, name: string, description: string) => run(async () => {
    const res = await api.post<{ role: RoleLite; appGrants: number }>(`/api/roles/${encodeURIComponent(source.id)}/copy`, { name, description });
    setDialog(null);
    await loadRoles(res.role.id);
    setNotice({ kind: 'ok', text: `已复制为新角色「${res.role.name}」：平台权限与 ${res.appGrants} 条应用授权${source.id === ADMIN_ROLE_ID ? '（不含系统管理员权限）' : ''}` });
  });

  const copyFrom = (target: RoleLite, sourceRoleId: string, mode: 'merge' | 'replace') => run(async () => {
    const source = roles.find(r => r.id === sourceRoleId);
    if (mode === 'replace' && !(await confirmDialog(
      `用「${source?.name ?? sourceRoleId}」的应用权限覆盖「${target.name}」？「${target.name}」现有的全部应用授权会先被清空。`,
      { danger: true, confirmText: '覆盖' },
    ))) return;
    const res = await api.post<{ copied: number }>(`${rolePath(target.id)}/copy`, { sourceRoleId, mode });
    setDialog(null);
    await loadRoleGrants(target.id);
    setNotice({ kind: 'ok', text: `已从「${source?.name ?? sourceRoleId}」${mode === 'replace' ? '覆盖' : '合并'}应用权限，新增 ${res.copied} 条授权` });
  });

  const deleteRole = async (target: RoleLite) => {
    if (!(await confirmDialog(`删除角色「${target.name}」？它的平台权限与全部应用授权会一并删除。仍有成员使用的角色不能删除。`, { danger: true, confirmText: '删除' }))) return;
    await run(async () => {
      await api.delete(`/api/roles/${encodeURIComponent(target.id)}`);
      await loadRoles();
      setNotice({ kind: 'ok', text: `已删除角色「${target.name}」` });
    });
  };

  // ---------------- 平台权限 ----------------

  const groups = useMemo(() => platformGroups(defs), [defs]);
  const togglePlatform = (ids: string[], on: boolean) => {
    setPlatformEdit(prev => {
      const next = new Set(prev && prev.key === rolePermsKey ? prev.set : role?.permissions ?? []);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return { key: rolePermsKey, set: next };
    });
  };

  const savePlatform = () => role && run(async () => {
    await api.put(`/api/roles/${encodeURIComponent(role.id)}`, { permissions: normalizePlatformDraft(platformDraft) });
    await loadRoles(role.id);
    setNotice({ kind: 'ok', text: '已保存平台权限。成员重新登录或登录令牌刷新后生效' });
  });

  // ---------------- 应用权限 ----------------

  const tree = useMemo(() => buildAppTree(apps, locale), [apps, locale]);
  const selectedApp = apps.find(a => a.appId === selectedAppId) ?? null;
  const items = useMemo(() => (selectedApp ? manifestPermissionItems(selectedApp, savedApp) : []), [selectedApp, savedApp]);
  const appGroups = useMemo(() => groupPermissions(items, query), [items, query]);
  const searching = query.trim().length > 0;

  const toggleApp = (ids: string[], on: boolean) => {
    if (!selectedRoleId || !selectedAppId) return;
    setAppEdit(prev => {
      const next = new Set(appEditValid(prev) ? prev.set : savedApp);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return { roleId: selectedRoleId, appId: selectedAppId, base: savedApp, set: next };
    });
  };

  const saveApp = () => role && selectedApp && run(async () => {
    const res = await api.put<{ added: string[]; removed: string[] }>(
      `${rolePath(role.id)}/${encodeURIComponent(selectedApp.appId)}`,
      { permissionIds: [...appDraft] },
    );
    await loadRoleGrants(role.id);
    setNotice({ kind: 'ok', text: `已保存「${appName(selectedApp, locale)}」：授予 ${res.added.length} 项，撤销 ${res.removed.length} 项` });
  });

  const toggleGroup = (g: PermissionGroupKey) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  const appBadge = (app: InstalledAppLite) => {
    const total = permissionCount(app);
    const granted = grantedDeclaredCount(app, roleGrants?.get(app.appId));
    const stale = (roleGrants?.get(app.appId)?.size ?? 0) - granted;
    return (
      <span className={`text-[10px] shrink-0 ${granted > 0 ? 'text-indigo-600' : 'text-gray-400'}`} title={`已授予 ${granted} 项，共 ${total} 项${stale > 0 ? `；另有 ${stale} 项已从清单删除` : ''}`}>
        {granted}/{total}{stale > 0 ? ' !' : ''}
      </span>
    );
  };

  const renderAppButton = (app: InstalledAppLite, indent: boolean, extra?: React.ReactNode) => (
    <button
      key={app.appId}
      onClick={() => { void selectApp(app.appId); }}
      className={`w-full text-left px-2 py-1.5 rounded-md text-xs flex items-center gap-1.5 ${indent ? 'pl-6' : ''} ${
        selectedAppId === app.appId ? 'bg-indigo-50 text-indigo-700' : 'text-gray-700 hover:bg-gray-50'}`}
      title={app.appId}
    >
      <span className="truncate flex-1">{appName(app, locale)}</span>
      {appBadge(app)}
      {extra}
    </button>
  );

  // ---------------- 渲染 ----------------

  const tabBtn = (key: RoleTab, label: string) => (
    <button
      key={key}
      onClick={() => setTab(key)}
      className={`px-4 py-2 text-xs font-medium border-b-2 transition-colors ${tab === key ? 'border-indigo-500 text-indigo-600' : 'border-transparent text-gray-400 hover:text-gray-600'}`}
    >
      {label}
      {key === 'platform' && platformDirty && <span className="ml-1 text-amber-500">•</span>}
      {key === 'apps' && appDirty && <span className="ml-1 text-amber-500">•</span>}
    </button>
  );

  const platformPane = role && (
    <div className="space-y-3 max-w-2xl">
      {builtin && (
        <div className="text-[11px] text-gray-500 bg-gray-50 rounded-lg px-3 py-2">
          内置角色的平台权限不可修改。需要不同的组合时，用「复制为新角色」得到一份可修改的副本。
          {isAdminRole && ' 管理员持有系统管理员权限，拥有全部平台权限。'}
        </div>
      )}
      {!builtin && !canPlatform && (
        <div className="text-[11px] text-gray-500 bg-gray-50 rounded-lg px-3 py-2">只读：修改平台权限需要「用户与组织」设置权限（cfg:users）。</div>
      )}
      {groups.map(g => {
        const enabled = !g.needsSettings || platformDraft.has(NAV_SETTINGS) || isAdminRole;
        const ids = g.items.map(p => p.id);
        const allOn = ids.every(id => isAdminRole || platformDraft.has(id));
        return (
          <div key={g.module} className={`border rounded-lg p-3 ${g.needsSettings ? 'border-indigo-100 bg-indigo-50/30' : 'border-gray-200'}`}>
            <div className="flex items-center gap-2 mb-2">
              {!platformReadOnly && enabled && (
                <input type="checkbox" checked={allOn} onChange={e => togglePlatform(ids, e.target.checked)} title="全选本组" />
              )}
              <span className="text-xs font-medium text-gray-700">{g.label}</span>
              {g.needsSettings && !enabled && <span className="text-[11px] text-gray-400">先勾选「导航菜单 → 设置」才能授予设置面板的分签</span>}
            </div>
            {enabled && (
              <div className="grid grid-cols-2 gap-x-4 gap-y-1">
                {g.items.map(p => (
                  <label key={p.id} className={`flex items-center gap-2 text-xs ${platformReadOnly ? 'text-gray-500' : 'text-gray-600 cursor-pointer hover:text-gray-800'}`}>
                    <input type="checkbox" disabled={platformReadOnly}
                      checked={isAdminRole || platformDraft.has(p.id)}
                      onChange={e => togglePlatform([p.id], e.target.checked)} />
                    {p.label}
                    <span className="text-[10px] font-mono text-gray-300">{p.id}</span>
                  </label>
                ))}
              </div>
            )}
          </div>
        );
      })}
      {!platformReadOnly && (
        <div className="flex items-center gap-2">
          <button onClick={() => { void savePlatform(); }} disabled={busy || !platformDirty}
            className="text-xs px-4 py-1.5 bg-indigo-600 text-white rounded-lg hover:bg-indigo-700 disabled:opacity-40">保存平台权限</button>
          <button onClick={() => setPlatformEdit(null)} disabled={busy || !platformDirty}
            className="text-xs px-3 py-1.5 border border-gray-200 rounded-lg hover:bg-gray-50 disabled:opacity-40">还原</button>
          <span className="text-[11px] text-gray-400">平台权限保存在角色上，成员重新登录或登录令牌刷新后生效</span>
        </div>
      )}
    </div>
  );

  const appsPane = role && (
    isAdminRole ? (
      <div className="text-sm text-gray-500 border border-dashed border-gray-200 rounded-lg py-10 text-center">
        管理员拥有全部见智应用的全部权限，不需要逐项授予
      </div>
    ) : (
      <div className="flex h-full min-h-[420px] border border-gray-200 rounded-lg overflow-hidden">
        <div className="w-56 shrink-0 border-r border-gray-200 overflow-y-auto p-2 space-y-0.5">
          <div className="text-[11px] text-gray-400 px-2 pb-1">应用（已授予 / 权限项数）</div>
          {appsError && <div className="text-xs text-red-500 px-2">{appsError}</div>}
          {!appsError && tree.length === 0 && <div className="text-xs text-gray-400 px-2 py-4">暂无已安装应用</div>}
          {tree.map(node => (
            <div key={node.app.appId}>
              {renderAppButton(node.app, false, node.hosted.length > 0 ? (
                <span
                  role="button"
                  onClick={e => {
                    e.stopPropagation();
                    setOpenHosts(prev => {
                      const next = new Set(prev);
                      if (next.has(node.app.appId)) next.delete(node.app.appId);
                      else next.add(node.app.appId);
                      return next;
                    });
                  }}
                  className="text-[10px] text-gray-500 bg-gray-100 rounded px-1 shrink-0 hover:bg-gray-200"
                  title="展开或收起托管应用"
                >
                  {openHosts.has(node.app.appId) ? '▾' : '▸'} {node.hosted.length}
                </span>
              ) : undefined)}
              {openHosts.has(node.app.appId) && node.hosted.map(h => renderAppButton(h, true))}
            </div>
          ))}
        </div>

        <div className="flex-1 min-w-0 overflow-y-auto p-3">
          {grantsError && <div className="text-xs text-red-500 mb-2">读取角色的应用授权失败：{grantsError}</div>}
          {!selectedApp ? (
            <div className="text-sm text-gray-400 text-center py-16">选择左侧的应用，勾选授予「{role.name}」的权限项</div>
          ) : (
            <div className="space-y-3">
              <div>
                <div className="flex items-baseline gap-2">
                  <h4 className="text-sm font-semibold">{appName(selectedApp, locale)}</h4>
                  <span className="text-[11px] text-gray-400">{selectedApp.appId}{selectedApp.version ? ` · v${selectedApp.version}` : ''}</span>
                </div>
                <p className="text-[11px] text-gray-400 mt-1">
                  勾选后保存，持有「{role.name}」角色的成员在「应用」入口看到对应功能，并按权限使用操作与数据范围。保存后立即生效，不需要重新发布应用。
                </p>
              </div>

              {items.length === 0 ? (
                <div className="text-sm text-gray-400 border border-dashed border-gray-200 rounded-lg py-8 text-center">
                  该应用没有声明权限项：普通用户无法获得它的功能，只有管理员可用
                </div>
              ) : (
                <>
                  <div className="sticky top-0 z-10 bg-white border border-gray-200 rounded-lg p-2 flex flex-wrap items-center gap-2">
                    <input value={query} onChange={e => setQuery(e.target.value)} placeholder={`搜索 ${items.length} 个权限项（编号、名称、说明）`}
                      className="flex-1 min-w-[160px] px-2 py-1 text-xs border border-gray-200 rounded outline-none focus:border-indigo-400" />
                    <span className="text-[11px] text-gray-500">已勾选 {appDraft.size} 项</span>
                    {appDirty && (() => {
                      const d = diffSets(savedApp, appDraft);
                      return <span className="text-[11px] text-amber-600">未保存：+{d.added.length} −{d.removed.length}</span>;
                    })()}
                    <button onClick={() => setAppEdit(null)} disabled={busy || !appDirty}
                      className="text-xs px-2.5 py-1 border border-gray-200 rounded hover:bg-gray-50 disabled:opacity-40">还原</button>
                    <button onClick={() => { void saveApp(); }} disabled={busy || !appDirty}
                      className="text-xs px-3 py-1 bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-40">保存</button>
                  </div>

                  {appGroups.length === 0 && <div className="text-xs text-gray-400 py-6 text-center">没有匹配的权限项</div>}
                  {appGroups.map(g => {
                    const open = searching || expanded.has(g.group);
                    const stale = g.group === 'undeclared';
                    const ids = g.items.map(p => p.id);
                    const allOn = ids.every(id => appDraft.has(id));
                    const on = ids.filter(id => appDraft.has(id)).length;
                    return (
                      <div key={g.group} className={`border rounded-lg ${stale ? 'border-amber-200' : 'border-gray-200'}`}>
                        <div className={`flex items-center gap-2 px-3 py-2 rounded-t-lg ${stale ? 'bg-amber-50' : 'bg-gray-50'}`}>
                          {!stale && <input type="checkbox" checked={allOn} onChange={e => toggleApp(ids, e.target.checked)} title="选择本组显示的全部项" />}
                          <button onClick={() => toggleGroup(g.group)} className="flex-1 text-left text-xs font-medium text-gray-700">
                            {open ? '▾' : '▸'} {g.label}
                            <span className="ml-1 text-gray-400 font-normal">{g.items.length} 项，已勾选 {on} 项</span>
                          </button>
                        </div>
                        {open && (
                          <div className="divide-y divide-gray-100">
                            {g.items.map(p => (
                              <label key={p.id} className="flex items-start gap-2 px-3 py-2 cursor-pointer hover:bg-gray-50">
                                <input type="checkbox" className="mt-0.5"
                                  disabled={!!p.undeclared && !savedApp.has(p.id)}
                                  title={p.undeclared ? '已从清单删除，只能撤销' : undefined}
                                  checked={appDraft.has(p.id)} onChange={e => toggleApp([p.id], e.target.checked)} />
                                <div className="flex-1 min-w-0">
                                  <div className="flex items-baseline gap-1.5 flex-wrap">
                                    <span className="text-xs text-gray-800">{i18nText(p.label, locale, p.id)}</span>
                                    <span className="text-[10px] font-mono text-gray-400">{p.id}</span>
                                    {p.default === 'user' && (
                                      <span className="text-[10px] text-gray-500 bg-gray-100 rounded px-1" title="manifest 的 default 为 user：接口与工具判定时没有授权也放行，但「应用」入口仍只看授权记录">默认放行</span>
                                    )}
                                    {savedApp.has(p.id) !== appDraft.has(p.id) && (
                                      <span className="text-[10px] text-amber-600">{appDraft.has(p.id) ? '待授予' : '待撤销'}</span>
                                    )}
                                  </div>
                                  {p.description && <div className="text-[11px] text-gray-400 mt-0.5">{i18nText(p.description, locale)}</div>}
                                </div>
                              </label>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    )
  );

  return (
    <div className="flex flex-col h-full min-h-[520px]">
      {canApps && (
        <div className="flex items-center gap-2 mb-3">
          <div className="inline-flex rounded-lg border border-gray-200 p-0.5 text-xs">
            {([['roles', '按角色授权'], ['apps', '按应用查看']] as const).map(([v, label]) => (
              <button key={v} onClick={() => { void switchView(v); }}
                className={`px-3 py-1 rounded-md ${view === v ? 'bg-indigo-600 text-white' : 'text-gray-600 hover:bg-gray-50'}`}>{label}</button>
            ))}
          </div>
          <span className="text-[11px] text-gray-400">
            {view === 'roles' ? '为角色授予平台权限与各见智应用的权限；成员通过所属角色获得权限' : '按应用查看全部授权对象，也可以给单个用户或部门授权'}
          </span>
        </div>
      )}

      {view === 'apps' && canApps ? (
        <div className="flex-1 min-h-0"><AppPermissionsPanel /></div>
      ) : (
        <div className="flex flex-1 min-h-0 border border-gray-200 rounded-lg overflow-hidden">
          {/* 左：角色列表 */}
          <div className="w-56 shrink-0 border-r border-gray-200 flex flex-col">
            <div className="flex items-center justify-between px-3 py-2 border-b border-gray-100">
              <span className="text-xs font-medium text-gray-600">角色（{roles.length}）</span>
              {canPlatform && (
                <button onClick={() => setDialog({ kind: 'create' })} className="text-[11px] px-2 py-0.5 bg-indigo-600 text-white rounded hover:bg-indigo-700">新建</button>
              )}
            </div>
            <div className="flex-1 overflow-y-auto p-2 space-y-0.5" data-testid="role-list">
              {loadError && <div className="text-xs text-red-500 px-2">{loadError}</div>}
              {roles.map(r => (
                <button key={r.id} onClick={() => { void selectRole(r.id); }}
                  className={`w-full text-left px-2 py-1.5 rounded-md ${selectedRoleId === r.id ? 'bg-indigo-50 text-indigo-700' : 'text-gray-700 hover:bg-gray-50'}`}>
                  <div className="flex items-center gap-1.5 text-xs">
                    <span className="truncate flex-1">{r.name}</span>
                    {isBuiltinRole(r) && <span className="text-[10px] bg-gray-100 text-gray-500 px-1 rounded shrink-0">内置</span>}
                  </div>
                  {r.description && <div className="text-[10px] text-gray-400 truncate">{r.description}</div>}
                </button>
              ))}
            </div>
          </div>

          {/* 右：所选角色 */}
          <div className="flex-1 min-w-0 flex flex-col">
            {!role ? (
              <div className="text-sm text-gray-400 text-center py-16">选择左侧的角色</div>
            ) : (
              <>
                <div className="px-4 pt-3 flex items-start gap-3">
                  <div className="flex-1 min-w-0">
                    <div className="flex items-baseline gap-2">
                      <h3 className="text-sm font-semibold">{role.name}</h3>
                      <span className="text-[11px] text-gray-400 font-mono">{role.id}</span>
                      {builtin && <span className="text-[10px] bg-gray-100 text-gray-500 px-1.5 py-0.5 rounded">内置</span>}
                    </div>
                    {role.description && <div className="text-[11px] text-gray-400 mt-0.5">{role.description}</div>}
                  </div>
                  <div className="flex items-center gap-2 shrink-0">
                    {canPlatform && !builtin && (
                      <button onClick={() => setDialog({ kind: 'edit', role })} className="text-xs text-gray-500 hover:text-gray-800">编辑</button>
                    )}
                    {canPlatform && canApps && (
                      <button onClick={() => setDialog({ kind: 'copy', role })} className="text-xs text-gray-500 hover:text-indigo-600"
                        title="复制平台权限与全部应用授权，得到一个新角色">复制为新角色</button>
                    )}
                    {canApps && !isAdminRole && (
                      <button onClick={() => setDialog({ kind: 'copyFrom', role })} className="text-xs text-gray-500 hover:text-indigo-600"
                        title="把其他角色的应用权限复制到本角色">从其他角色复制应用权限</button>
                    )}
                    {canPlatform && !builtin && (
                      <button onClick={() => { void deleteRole(role); }} className="text-xs text-red-400 hover:text-red-600">删除</button>
                    )}
                  </div>
                </div>

                <div className="flex border-b border-gray-200 px-2 mt-2">
                  {tabBtn('platform', '平台权限')}
                  {canApps && tabBtn('apps', '应用权限')}
                </div>

                {notice && (
                  <div className={`mx-4 mt-3 text-xs rounded-lg px-3 py-2 ${notice.kind === 'ok' ? 'bg-green-50 text-green-700' : 'bg-red-50 text-red-600'}`}>{notice.text}</div>
                )}

                <div className="flex-1 min-h-0 overflow-y-auto p-4">
                  {tab === 'platform' || !canApps ? platformPane : appsPane}
                </div>
              </>
            )}
          </div>
        </div>
      )}

      {dialog?.kind === 'create' && (
        <RoleNameDialog
          title="新建角色"
          initialName=""
          initialDescription=""
          baseRoles={roles.filter(r => r.id === 'user' || r.id === ADMIN_ROLE_ID)}
          busy={busy}
          onCancel={() => setDialog(null)}
          onSubmit={(name, desc, base) => { void createRole(name, desc, base ?? 'user'); }}
        />
      )}
      {dialog?.kind === 'edit' && (
        <RoleNameDialog
          title="编辑角色"
          initialName={dialog.role.name}
          initialDescription={dialog.role.description}
          busy={busy}
          onCancel={() => setDialog(null)}
          onSubmit={(name, desc) => { void editRole(dialog.role, name, desc); }}
        />
      )}
      {dialog?.kind === 'copy' && (
        <RoleNameDialog
          title={`复制「${dialog.role.name}」为新角色`}
          hint={`新角色带上「${dialog.role.name}」的平台权限与全部应用授权${dialog.role.id === ADMIN_ROLE_ID ? '，但不含系统管理员权限' : ''}；之后两个角色各自调整，互不影响。`}
          initialName={copyRoleName(dialog.role.name, roles.map(r => r.name))}
          initialDescription={dialog.role.description}
          submitText="复制"
          busy={busy}
          onCancel={() => setDialog(null)}
          onSubmit={(name, desc) => { void copyRole(dialog.role, name, desc); }}
        />
      )}
      {dialog?.kind === 'copyFrom' && (
        <CopyFromDialog
          target={dialog.role}
          sources={roles.filter(r => r.id !== dialog.role.id && r.id !== ADMIN_ROLE_ID)}
          busy={busy}
          onCancel={() => setDialog(null)}
          onSubmit={(sourceId, mode) => { void copyFrom(dialog.role, sourceId, mode); }}
        />
      )}
    </div>
  );
}

function Modal({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50">
      <div className="bg-white rounded-xl p-5 w-[420px] shadow-xl">
        <h3 className="text-sm font-semibold mb-3">{title}</h3>
        {children}
      </div>
    </div>
  );
}

function RoleNameDialog(props: {
  title: string;
  hint?: string;
  initialName: string;
  initialDescription: string;
  baseRoles?: RoleLite[];
  submitText?: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (name: string, description: string, baseRoleId?: string) => void;
}) {
  const [name, setName] = useState(props.initialName);
  const [desc, setDesc] = useState(props.initialDescription);
  const [base, setBase] = useState('user');
  return (
    <Modal title={props.title}>
      <form onSubmit={e => { e.preventDefault(); if (name.trim()) props.onSubmit(name.trim(), desc.trim(), props.baseRoles ? base : undefined); }} className="space-y-3">
        {props.hint && <p className="text-[11px] text-gray-500">{props.hint}</p>}
        <div>
          <label className="block text-xs text-gray-500 mb-1">角色名称</label>
          <input autoFocus value={name} onChange={e => setName(e.target.value)} required
            className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500" />
        </div>
        <div>
          <label className="block text-xs text-gray-500 mb-1">说明</label>
          <input value={desc} onChange={e => setDesc(e.target.value)}
            className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500" />
        </div>
        {props.baseRoles && (
          <div>
            <label className="block text-xs text-gray-500 mb-1">平台权限起点（内置角色）</label>
            <div className="flex gap-3">
              {props.baseRoles.map(r => (
                <label key={r.id} className="flex items-center gap-1.5 text-xs text-gray-600 cursor-pointer">
                  <input type="radio" name="baseRoleId" value={r.id} checked={base === r.id} onChange={() => setBase(r.id)} />
                  {r.name}
                </label>
              ))}
            </div>
            <div className="text-[10px] text-gray-400 mt-1">新角色先带上所选内置角色的平台权限（不含系统管理员权限），创建后再调整；应用权限从空开始</div>
          </div>
        )}
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={props.onCancel} className="px-4 py-1.5 text-xs border border-gray-200 rounded-lg">取消</button>
          <button type="submit" disabled={props.busy || !name.trim()} className="px-4 py-1.5 bg-indigo-600 text-white text-xs rounded-lg disabled:opacity-40">
            {props.submitText ?? '保存'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

function CopyFromDialog(props: {
  target: RoleLite;
  sources: RoleLite[];
  busy: boolean;
  onCancel: () => void;
  onSubmit: (sourceRoleId: string, mode: 'merge' | 'replace') => void;
}) {
  const [source, setSource] = useState(props.sources[0]?.id ?? '');
  const [mode, setMode] = useState<'merge' | 'replace'>('merge');
  return (
    <Modal title={`复制应用权限到「${props.target.name}」`}>
      <form onSubmit={e => { e.preventDefault(); if (source) props.onSubmit(source, mode); }} className="space-y-3">
        <div>
          <label className="block text-xs text-gray-500 mb-1">来源角色</label>
          <select value={source} onChange={e => setSource(e.target.value)}
            className="w-full px-3 py-1.5 border border-gray-200 rounded-lg text-sm outline-none focus:border-indigo-500">
            {props.sources.length === 0 && <option value="">没有可选的角色</option>}
            {props.sources.map(r => <option key={r.id} value={r.id}>{r.name}</option>)}
          </select>
        </div>
        <div className="space-y-1">
          <label className="flex items-start gap-1.5 text-xs text-gray-600 cursor-pointer">
            <input type="radio" className="mt-0.5" checked={mode === 'merge'} onChange={() => setMode('merge')} />
            <span>合并：保留「{props.target.name}」已有的应用授权，补上来源角色有而它没有的</span>
          </label>
          <label className="flex items-start gap-1.5 text-xs text-gray-600 cursor-pointer">
            <input type="radio" className="mt-0.5" checked={mode === 'replace'} onChange={() => setMode('replace')} />
            <span>覆盖：先清空「{props.target.name}」的全部应用授权，再复制来源角色的</span>
          </label>
        </div>
        <p className="text-[11px] text-gray-400">只复制应用权限，平台权限不变。复制范围是全部见智应用，立即生效。</p>
        <div className="flex justify-end gap-2 pt-1">
          <button type="button" onClick={props.onCancel} className="px-4 py-1.5 text-xs border border-gray-200 rounded-lg">取消</button>
          <button type="submit" disabled={props.busy || !source} className="px-4 py-1.5 bg-indigo-600 text-white text-xs rounded-lg disabled:opacity-40">复制</button>
        </div>
      </form>
    </Modal>
  );
}
