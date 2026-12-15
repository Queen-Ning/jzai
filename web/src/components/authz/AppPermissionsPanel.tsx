'use client';

/**
 * 设置 →「应用权限」（MC12，T-P-20，仅管理员）。
 * 左侧应用列表（托管应用折叠在宿主下面）；右侧按分组列出权限项与已授权的用户、角色、部门，可增删；
 * 可勾选多个权限项一次授予同一个对象：逐项调用 POST /api/app-store/apps/:appId/grants，结束后显示成功与失败条数，失败项可重试。
 * 授权属于上线运行期（30 AD24）：在这里调整不需要重新发布应用。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useI18n } from '@/i18n';
import { api } from '@/lib/api-client';
import { confirmDialog } from '@/components/AppDialog';
import {
  COLLAPSE_THRESHOLD, TARGET_TYPE_LABELS, appName, buildAppTree, groupPermissions, grantedCount, holdsPermission,
  i18nText, permissionCount, runSequential, subjectOptions,
  type BatchResult, type GrantTargetRef, type GrantTargetType, type InstalledAppLite, type PermissionGrantSummary,
  type PermissionGroupKey, type Subjects,
} from '@/lib/app-permissions';

const STATUS_LABELS: Record<string, string> = {
  license_expired: '授权到期',
  failed: '安装失败',
  installing: '安装中',
  upgrading: '升级中',
  uninstalling: '卸载中',
};

const TARGET_ICONS: Record<GrantTargetType, string> = { user: '👤', role: '👥', department: '🏢' };

const appPath = (appId: string) => `/api/app-store/apps/${encodeURIComponent(appId)}`;

export default function AppPermissionsPanel() {
  const { locale } = useI18n();
  const [apps, setApps] = useState<InstalledAppLite[]>([]);
  const [appsError, setAppsError] = useState('');
  const [openHosts, setOpenHosts] = useState<Set<string>>(new Set());
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const [perms, setPerms] = useState<PermissionGrantSummary[] | null>(null);
  const [permsError, setPermsError] = useState('');
  const [subjects, setSubjects] = useState<Subjects | null>(null);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Set<PermissionGroupKey>>(new Set());
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [targetType, setTargetType] = useState<GrantTargetType>('role');
  const [targetId, setTargetId] = useState('');
  const [running, setRunning] = useState(false);
  const [batch, setBatch] = useState<BatchResult<string> | null>(null);
  const [notice, setNotice] = useState('');

  useEffect(() => {
    api.get<InstalledAppLite[]>('/api/app-store/apps')
      .then(list => setApps(Array.isArray(list) ? list : []))
      .catch((e: Error) => setAppsError(e.message));
  }, []);

  const tree = useMemo(() => buildAppTree(apps, locale), [apps, locale]);
  const selectedApp = apps.find(a => a.appId === selectedId) ?? null;

  const loadPerms = useCallback(async (appId: string) => {
    try {
      const rows = await api.get<PermissionGrantSummary[]>(`${appPath(appId)}/grants/summary`);
      setPerms(Array.isArray(rows) ? rows : []);
      setPermsError('');
      return Array.isArray(rows) ? rows : [];
    } catch (e) {
      setPermsError((e as Error).message);
      return null;
    }
  }, []);

  const selectApp = async (appId: string) => {
    setSelectedId(appId);
    setPerms(null);
    setPermsError('');
    setQuery('');
    setChecked(new Set());
    setBatch(null);
    setNotice('');
    const rows = await loadPerms(appId);
    // 权限项少时全部展开；多时（数百项）默认折叠，用搜索或点开分组
    if (rows) {
      setExpanded(rows.length <= COLLAPSE_THRESHOLD
        ? new Set(rows.map(r => (r.undeclared ? 'undeclared' : r.group) as PermissionGroupKey))
        : new Set());
    }
    if (!subjects) {
      api.get<Subjects>(`/api/authz/app/${encodeURIComponent(appId)}/subjects`)
        .then(s => setSubjects(s))
        .catch((e: Error) => setNotice(`无法读取用户、角色与部门：${e.message}`));
    }
  };

  const groups = useMemo(() => groupPermissions(perms ?? [], query), [perms, query]);
  const searching = query.trim().length > 0;
  const options = subjectOptions(subjects, targetType);

  const writeGrant = (appId: string, permissionId: string, type: GrantTargetType, id: string, level: 'user' | 'none') =>
    api.post(`${appPath(appId)}/grants`, { permissionId, targetType: type, targetId: id, level });

  const grantChecked = async (ids: string[]) => {
    if (!selectedId || !targetId || ids.length === 0) return;
    setRunning(true);
    setNotice('');
    const result = await runSequential(ids, id => writeGrant(selectedId, id, targetType, targetId, 'user'));
    setBatch(result);
    // 成功的取消勾选，失败的保留勾选，便于重试
    setChecked(new Set(result.failed.map(f => f.item)));
    await loadPerms(selectedId);
    setRunning(false);
  };

  const revoke = async (p: PermissionGrantSummary, type: GrantTargetType, target: GrantTargetRef) => {
    if (!selectedId) return;
    const who = `${TARGET_TYPE_LABELS[type]}「${target.name ?? target.id}」`;
    if (!(await confirmDialog(`撤销${who}的「${i18nText(p.label, locale, p.id)}」权限？`, { danger: true, confirmText: '撤销' }))) return;
    try {
      await writeGrant(selectedId, p.id, type, target.id, 'none');
      setNotice(`已撤销${who}的「${i18nText(p.label, locale, p.id)}」`);
    } catch (e) {
      setNotice(`撤销失败：${(e as Error).message}`);
    }
    await loadPerms(selectedId);
  };

  const toggleChecked = (ids: string[], on: boolean) => {
    setChecked(prev => {
      const next = new Set(prev);
      for (const id of ids) {
        if (on) next.add(id);
        else next.delete(id);
      }
      return next;
    });
  };

  const toggleGroup = (g: PermissionGroupKey) => {
    setExpanded(prev => {
      const next = new Set(prev);
      if (next.has(g)) next.delete(g);
      else next.add(g);
      return next;
    });
  };

  const renderAppButton = (app: InstalledAppLite, indent: boolean, extra?: React.ReactNode) => (
    <button
      key={app.appId}
      onClick={() => { void selectApp(app.appId); }}
      className={`w-full text-left px-2 py-1.5 rounded-md text-xs flex items-center gap-1.5 ${indent ? 'pl-6' : ''} ${
        selectedId === app.appId ? 'bg-indigo-50 text-indigo-700' : 'text-gray-700 hover:bg-gray-50'}`}
      title={app.appId}
    >
      <span className="truncate flex-1">{appName(app, locale)}</span>
      {app.status && app.status !== 'active' && (
        <span className="text-[10px] text-amber-700 bg-amber-50 rounded px-1 shrink-0">{STATUS_LABELS[app.status] ?? app.status}</span>
      )}
      <span className="text-[10px] text-gray-400 shrink-0">{permissionCount(app)}</span>
      {extra}
    </button>
  );

  const targetChips = (p: PermissionGrantSummary) => {
    const all: Array<[GrantTargetType, GrantTargetRef]> = [
      ...p.users.map(t => ['user', t] as [GrantTargetType, GrantTargetRef]),
      ...p.roles.map(t => ['role', t] as [GrantTargetType, GrantTargetRef]),
      ...p.departments.map(t => ['department', t] as [GrantTargetType, GrantTargetRef]),
    ];
    if (all.length === 0) return <span className="text-[11px] text-gray-300">未授权</span>;
    return all.map(([type, t]) => (
      <span key={`${type}:${t.id}`}
        className={`inline-flex items-center gap-1 text-[11px] rounded px-1.5 py-0.5 border ${t.name ? 'border-gray-200 bg-gray-50 text-gray-700' : 'border-dashed border-gray-300 text-gray-400'}`}
        title={`${TARGET_TYPE_LABELS[type]} ${t.id}${t.name ? '' : '（已删除）'}${t.level === 'admin' ? '，管理级' : ''}`}>
        <span>{TARGET_ICONS[type]}</span>
        <span className="truncate max-w-[120px]">{t.name ?? t.id}</span>
        <button onClick={() => { void revoke(p, type, t); }} className="text-gray-400 hover:text-red-500" title="撤销">×</button>
      </span>
    ));
  };

  return (
    <div className="flex h-full min-h-[480px] border border-gray-200 rounded-lg overflow-hidden">
      {/* 左：应用列表 */}
      <div className="w-60 shrink-0 border-r border-gray-200 overflow-y-auto p-2 space-y-0.5">
        <div className="text-[11px] text-gray-400 px-2 pb-1">应用（右侧数字为权限项数）</div>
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
            ) : node.orphanHostId ? (
              <span className="text-[10px] text-gray-400 shrink-0" title={`宿主 ${node.orphanHostId} 未安装`}>托管</span>
            ) : undefined)}
            {openHosts.has(node.app.appId) && node.hosted.map(h => renderAppButton(h, true))}
          </div>
        ))}
      </div>

      {/* 右：权限项 */}
      <div className="flex-1 min-w-0 overflow-y-auto p-4">
        {!selectedApp ? (
          <div className="text-sm text-gray-400 text-center py-16">选择左侧的应用，查看并授予它的权限项</div>
        ) : (
          <div className="space-y-3">
            <div>
              <div className="flex items-baseline gap-2">
                <h3 className="text-sm font-semibold">{appName(selectedApp, locale)}</h3>
                <span className="text-[11px] text-gray-400">{selectedApp.appId}{selectedApp.version ? ` · v${selectedApp.version}` : ''}</span>
              </div>
              <p className="text-[11px] text-gray-400 mt-1">
                授予用户、角色或部门后，对方在「应用」入口看到对应功能，并按权限使用操作与数据范围。
                「应用」入口只看这里的授权记录；未授予任何对象的功能只有管理员能看到。调整授权不需要重新发布应用。
              </p>
            </div>

            {permsError && <div className="text-xs text-red-500">{permsError}</div>}
            {perms && perms.length === 0 && (
              <div className="text-sm text-gray-400 border border-dashed border-gray-200 rounded-lg py-8 text-center">
                该应用没有声明权限项：普通用户无法获得它的功能，只有管理员可用
              </div>
            )}

            {perms && perms.length > 0 && (
              <>
                {/* 批量授予 */}
                <div className="sticky top-0 z-10 bg-white border border-gray-200 rounded-lg p-2.5 flex flex-wrap items-center gap-2">
                  <input value={query} onChange={e => setQuery(e.target.value)} placeholder={`搜索 ${perms.length} 个权限项（编号、名称、说明）`}
                    className="flex-1 min-w-[180px] px-2 py-1 text-xs border border-gray-200 rounded outline-none focus:border-indigo-400" />
                  <span className="text-[11px] text-gray-500">已选 {checked.size} 项，授予</span>
                  <select value={targetType} onChange={e => { setTargetType(e.target.value as GrantTargetType); setTargetId(''); }}
                    className="text-xs border border-gray-300 rounded px-1.5 py-1">
                    {(['role', 'department', 'user'] as const).map(t => <option key={t} value={t}>{TARGET_TYPE_LABELS[t]}</option>)}
                  </select>
                  <select value={targetId} onChange={e => setTargetId(e.target.value)}
                    className="text-xs border border-gray-300 rounded px-1.5 py-1 max-w-[200px]">
                    <option value="">选择{TARGET_TYPE_LABELS[targetType]}…</option>
                    {options.map(o => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                  <button
                    onClick={() => { void grantChecked([...checked]); }}
                    disabled={running || checked.size === 0 || !targetId}
                    className="text-xs px-3 py-1 bg-indigo-600 text-white rounded hover:bg-indigo-700 disabled:opacity-40"
                  >
                    {running ? '授予中…' : '授予'}
                  </button>
                  {checked.size > 0 && (
                    <button onClick={() => setChecked(new Set())} className="text-[11px] text-gray-400 hover:text-gray-600">清除选择</button>
                  )}
                </div>

                {batch && (
                  <div className={`text-xs rounded-lg px-3 py-2 ${batch.failed.length ? 'bg-amber-50 text-amber-800' : 'bg-green-50 text-green-700'}`}>
                    成功 {batch.succeeded.length} 条，失败 {batch.failed.length} 条
                    {batch.failed.length > 0 && (
                      <>
                        <ul className="mt-1 space-y-0.5">
                          {batch.failed.map(f => <li key={f.item} className="font-mono text-[11px]">{f.item}：{f.error}</li>)}
                        </ul>
                        <button onClick={() => { void grantChecked(batch.failed.map(f => f.item)); }} disabled={running || !targetId}
                          className="mt-1.5 text-[11px] px-2 py-0.5 border border-amber-300 rounded hover:bg-amber-100 disabled:opacity-40">
                          重试失败项
                        </button>
                      </>
                    )}
                  </div>
                )}
                {notice && <div className="text-xs text-indigo-600">{notice}</div>}

                {groups.length === 0 && <div className="text-xs text-gray-400 py-6 text-center">没有匹配的权限项</div>}
                {groups.map(g => {
                  const open = searching || expanded.has(g.group);
                  const stale = g.group === 'undeclared';
                  const ids = g.items.map(p => p.id);
                  const allChecked = ids.every(id => checked.has(id));
                  return (
                    <div key={g.group} className={`border rounded-lg ${stale ? 'border-amber-200' : 'border-gray-200'}`}>
                      <div className={`flex items-center gap-2 px-3 py-2 rounded-t-lg ${stale ? 'bg-amber-50' : 'bg-gray-50'}`}>
                        {!stale && (
                          <input type="checkbox" checked={allChecked} onChange={e => toggleChecked(ids, e.target.checked)} title="选择本组显示的全部项" />
                        )}
                        <button onClick={() => toggleGroup(g.group)} className="flex-1 text-left text-xs font-medium text-gray-700">
                          {open ? '▾' : '▸'} {g.label}
                          <span className="ml-1 text-gray-400 font-normal">{g.items.length} 项，已授权 {g.items.filter(p => grantedCount(p) > 0).length} 项</span>
                        </button>
                      </div>
                      {open && (
                        <div className="divide-y divide-gray-100">
                          {g.items.map(p => (
                            <div key={p.id} className="flex items-start gap-2 px-3 py-2">
                              <input type="checkbox" className="mt-0.5" disabled={!!p.undeclared}
                                title={p.undeclared ? '已从清单删除，只能撤销' : undefined}
                                checked={checked.has(p.id)} onChange={e => toggleChecked([p.id], e.target.checked)} />
                              <div className="flex-1 min-w-0">
                                <div className="flex items-baseline gap-1.5 flex-wrap">
                                  <span className="text-xs text-gray-800">{i18nText(p.label, locale, p.id)}</span>
                                  <span className="text-[10px] font-mono text-gray-400">{p.id}</span>
                                  {p.default === 'user' && (
                                    <span className="text-[10px] text-gray-500 bg-gray-100 rounded px-1" title="manifest 的 default 为 user：接口与工具判定时没有授权也放行，但「应用」入口仍只看授权记录">默认放行</span>
                                  )}
                                  {targetId && holdsPermission(p, targetType, targetId) && (
                                    <span className="text-[10px] text-green-600">所选对象已持有</span>
                                  )}
                                </div>
                                {p.description && <div className="text-[11px] text-gray-400 mt-0.5">{i18nText(p.description, locale)}</div>}
                                <div className="flex flex-wrap gap-1 mt-1">{targetChips(p)}</div>
                              </div>
                            </div>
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
  );
}
