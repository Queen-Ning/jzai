'use client';

/**
 * 应用权限面板（设置 → 应用权限）。
 *
 * 布局：
 * - 左：应用列表（右侧数字为权限项数）
 * - 右：应用名 + appId + 版本 → 说明 → 搜索 + 批量授予栏 → 按分组排列的权限项
 *
 * 交互：
 * - 勾选若干权限项，选「用户/角色/部门 + 具体对象」，点「授予」批量加授权
 * - 已授权对象以标签展示，点 × 即时撤销
 *
 * 写入语义：PUT /api/authz/app/:appId/grants 是整体替换，所以每次先读全量再合并。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { getMainUrl } from '@/lib/env';
import { Icon } from '@/components/ui/Icon';
import {
  COLLAPSE_THRESHOLD,
  PERMISSION_GROUP_LABELS,
  PERMISSION_GROUP_ORDER,
  appName,
  buildAppTree,
  i18nText,
  matchesPermission,
  permissionCount,
  type AppTreeNode,
  type InstalledAppLite,
  type PermissionGrantSummary,
} from '@/lib/app-permissions';

const MAIN_URL = getMainUrl();

interface GrantRow {
  subId?: string;
  targetType: 'user' | 'role' | 'department';
  targetId: string;
  level: 'none' | 'user' | 'admin';
}

interface Subject {
  id: string;
  name?: string | null;
  username?: string | null;
  displayName?: string | null;
}

const TYPE_LABEL: Record<'user' | 'role' | 'department', string> = {
  user: '用户',
  role: '角色',
  department: '部门',
};

export default function AppPermissionsPanel() {
  const { token } = useAuth();
  const [apps, setApps] = useState<InstalledAppLite[]>([]);
  const [loading, setLoading] = useState(true);
  const [selected, setSelected] = useState<string | null>(null);
  const [perms, setPerms] = useState<PermissionGrantSummary[]>([]);
  const [permsLoading, setPermsLoading] = useState(false);
  const [query, setQuery] = useState('');
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [error, setError] = useState('');

  // 批量授予
  const [checked, setChecked] = useState<Set<string>>(new Set());
  const [bulkType, setBulkType] = useState<'user' | 'role' | 'department'>('role');
  const [bulkTarget, setBulkTarget] = useState('');
  const [subjects, setSubjects] = useState<{ users: Subject[]; roles: Subject[]; departments: Subject[] }>({
    users: [], roles: [], departments: [],
  });
  const [saving, setSaving] = useState(false);

  const headers = useCallback(
    (): Record<string, string> => (token ? { Authorization: `Bearer ${token}` } : {}),
    [token],
  );

  // 应用列表
  useEffect(() => {
    if (!token) return;
    let alive = true;
    setLoading(true);
    fetch(`${MAIN_URL}/api/app-store/apps`, { headers: headers() })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((data) => {
        if (!alive) return;
        const list: InstalledAppLite[] = Array.isArray(data) ? data : data?.apps ?? [];
        setApps(list);
        if (list.length && !selected) setSelected(list[0].appId);
      })
      .catch(() => alive && setError('应用列表加载失败'))
      .finally(() => alive && setLoading(false));
    return () => { alive = false; };
  }, [token, headers, selected]);

  const tree: AppTreeNode[] = useMemo(() => buildAppTree(apps, 'zh'), [apps]);

  const loadPerms = useCallback(
    (appId: string) => {
      if (!token) return;
      setPermsLoading(true);
      fetch(`${MAIN_URL}/api/app-store/apps/${encodeURIComponent(appId)}/grants/summary`, {
        headers: headers(),
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((data) => setPerms(Array.isArray(data) ? data : data?.permissions ?? []))
        .catch(() => setPerms([]))
        .finally(() => setPermsLoading(false));
    },
    [token, headers],
  );

  useEffect(() => {
    if (selected) { setPerms([]); setChecked(new Set()); loadPerms(selected); }
  }, [selected, loadPerms]);

  // 可授权的用户/角色/部门
  useEffect(() => {
    if (!token || !selected) return;
    let alive = true;
    fetch(`${MAIN_URL}/api/authz/app/${encodeURIComponent(selected)}/subjects`, { headers: headers() })
      .then((r) => (r.ok ? r.json() : null))
      .then((s) => {
        if (!alive || !s) return;
        setSubjects({ users: s.users ?? [], roles: s.roles ?? [], departments: s.departments ?? [] });
      })
      .catch(() => {});
    return () => { alive = false; };
  }, [token, selected, headers]);

  const filtered = useMemo(() => perms.filter((p) => matchesPermission(p, query)), [perms, query]);

  const grouped = useMemo(() => {
    const map = new Map<string, PermissionGrantSummary[]>();
    for (const g of PERMISSION_GROUP_ORDER) map.set(g, []);
    for (const p of filtered) {
      const key = (map.has(p.group) ? p.group : 'other') as string;
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(p);
    }
    return [...map.entries()].filter(([, list]) => list.length > 0);
  }, [filtered]);

  const grantTotal = (p: PermissionGrantSummary) => p.users.length + p.roles.length + p.departments.length;
  const currentApp = apps.find((a) => a.appId === selected);
  const targetList = bulkType === 'user' ? subjects.users : bulkType === 'role' ? subjects.roles : subjects.departments;
  const subjectLabel = (s: Subject) => s.displayName || s.username || s.name || s.id;

  /**
   * 写入一条授权。
   * 注意：必须用 app-store 的接口（写 jz_app_grants），
   * authz 的 PUT /api/authz/app/:id/grants 写的是 jz_resource_grants，
   * 而本页的 summary 读的是 jz_app_grants，用错了就会出现「保存成功但列表不变」。
   * level = 'none' 表示撤销。
   */
  const postGrant = async (
    permissionId: string,
    targetType: 'user' | 'role' | 'department',
    targetId: string,
    level: 'user' | 'admin' | 'none',
  ): Promise<boolean> => {
    if (!selected) return false;
    const r = await fetch(`${MAIN_URL}/api/app-store/apps/${encodeURIComponent(selected)}/grants`, {
      method: 'POST',
      headers: { ...headers(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ permissionId, targetType, targetId, level }),
    });
    return r.ok;
  };

  /** 批量授予：逐个权限项写入 */
  const grantBulk = async () => {
    if (!selected || !bulkTarget || checked.size === 0) return;
    setSaving(true);
    setError('');
    try {
      const ids = [...checked];
      let ok = 0;
      for (const permissionId of ids) {
        if (await postGrant(permissionId, bulkType, bulkTarget, 'user')) ok += 1;
      }
      if (ok === ids.length) {
        setChecked(new Set());
        setBulkTarget('');
        loadPerms(selected);
      } else {
        setError(`授予失败 ${ids.length - ok} 项，请重试`);
        loadPerms(selected);
      }
    } finally {
      setSaving(false);
    }
  };

  /** 撤销：写 level='none' */
  const revoke = async (permissionId: string, targetType: string, targetId: string) => {
    if (!selected) return;
    setSaving(true);
    setError('');
    try {
      const ok = await postGrant(permissionId, targetType as any, targetId, 'none');
      if (ok) loadPerms(selected);
      else setError('撤销失败，请重试');
    } finally {
      setSaving(false);
    }
  };

  const toggleCheck = (id: string) => {
    setChecked((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleGroup = (list: PermissionGrantSummary[], on: boolean) => {
    setChecked((prev) => {
      const next = new Set(prev);
      for (const p of list) { if (on) next.add(p.id); else next.delete(p.id); }
      return next;
    });
  };

  if (loading) return <div className="text-xs text-gray-400 py-8 text-center">加载应用列表…</div>;
  if (error && !apps.length) return <div className="text-xs text-red-500 py-8 text-center">{error}</div>;
  if (!apps.length) return <div className="text-xs text-gray-400 py-8 text-center">还没有安装应用</div>;

  return (
    <div className="flex gap-3 h-full min-h-0">
      {/* 左：应用列表 */}
      <div className="w-52 shrink-0 border border-gray-200 rounded-lg overflow-hidden flex flex-col min-h-0">
        <div className="px-3 py-2 border-b border-gray-100 text-[11px] text-gray-500 bg-gray-50 shrink-0">
          应用
        </div>
        <div className="overflow-y-auto py-1">
          {tree.map((node) => (
            <div key={node.app.appId}>
              <button
                onClick={() => setSelected(node.app.appId)}
                className={`w-full text-left px-3 py-2 text-xs flex items-center gap-2 transition-colors ${
                  selected === node.app.appId
                    ? 'bg-indigo-50 text-indigo-700 font-medium'
                    : 'text-gray-700 hover:bg-gray-50'
                }`}
              >
                <span className="truncate flex-1">{appName(node.app, 'zh')}</span>
                {permissionCount(node.app) > 0 && (
                  <span className="text-[10px] text-gray-400 tabular-nums">{permissionCount(node.app)}</span>
                )}
              </button>
              {node.hosted.map((h) => (
                <button
                  key={h.appId}
                  onClick={() => setSelected(h.appId)}
                  className={`w-full text-left pl-7 pr-3 py-1.5 text-[11px] flex items-center gap-2 ${
                    selected === h.appId ? 'bg-indigo-50 text-indigo-700' : 'text-gray-500 hover:bg-gray-50'
                  }`}
                >
                  <span className="truncate">{appName(h, 'zh')}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>

      {/* 右：权限清单 */}
      <div className="flex-1 min-w-0 flex flex-col border border-gray-200 rounded-lg overflow-hidden min-h-0">
        {/* 标题 + 说明 */}
        <div className="px-4 py-2.5 border-b border-gray-100 shrink-0">
          <div className="flex items-baseline gap-2 flex-wrap">
            <span className="text-sm font-medium text-gray-800">
              {currentApp ? appName(currentApp, 'zh') : '选择应用'}
            </span>
            {selected && <span className="text-[11px] text-gray-400 font-mono">{selected}</span>}
            {(currentApp as any)?.version && (
              <span className="text-[11px] text-gray-400">· v{(currentApp as any).version}</span>
            )}
          </div>
          <p className="text-[11px] text-gray-400 mt-1 leading-relaxed">
            授予用户、角色或部门后，对方在「应用」入口看到对应功能，并按权限使用操作与数据范围。
            调配授权不需要重新发布应用。
          </p>
        </div>

        {/* 搜索 + 批量授予 */}
        <div className="px-3 py-2 border-b border-gray-100 flex items-center gap-2 flex-wrap shrink-0">
          <div className="relative">
            <Icon name="search" size={12} className="absolute left-2 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={`搜索 ${perms.length} 个权限项（编号、名称、说明）`}
              className="pl-7 pr-2 py-1 text-[11px] border border-gray-200 rounded-md w-60 focus:outline-none focus:border-indigo-400"
            />
          </div>

          <div className="flex-1" />

          <span className="text-[11px] text-gray-500 tabular-nums">已选 {checked.size} 项，授予</span>
          <select
            value={bulkType}
            onChange={(e) => { setBulkType(e.target.value as any); setBulkTarget(''); }}
            className="text-[11px] border border-gray-200 rounded-md px-1.5 py-1 text-gray-600 focus:outline-none focus:border-indigo-400"
          >
            <option value="role">角色</option>
            <option value="user">用户</option>
            <option value="department">部门</option>
          </select>
          <select
            value={bulkTarget}
            onChange={(e) => setBulkTarget(e.target.value)}
            className="text-[11px] border border-gray-200 rounded-md px-1.5 py-1 text-gray-600 max-w-[150px] focus:outline-none focus:border-indigo-400"
          >
            <option value="">选择{TYPE_LABEL[bulkType]}…</option>
            {targetList.map((s) => (
              <option key={s.id} value={s.id}>{subjectLabel(s)}</option>
            ))}
          </select>
          <button
            onClick={grantBulk}
            disabled={saving || checked.size === 0 || !bulkTarget}
            className="text-[11px] px-3 py-1 rounded-md bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {saving ? '处理中…' : '授予'}
          </button>
        </div>

        {error && (
          <div className="px-3 py-1.5 text-[11px] text-red-500 bg-red-50 border-b border-red-100 shrink-0">{error}</div>
        )}

        {/* 权限项 */}
        <div className="flex-1 overflow-y-auto">
          {permsLoading ? (
            <div className="text-xs text-gray-400 py-10 text-center">加载中…</div>
          ) : !filtered.length ? (
            <div className="text-xs text-gray-400 py-10 text-center">
              {perms.length ? '没有匹配的权限' : '该应用没有对外暴露权限'}
            </div>
          ) : (
            grouped.map(([group, list]) => {
              const collapsed = !expanded[group] && list.length > COLLAPSE_THRESHOLD;
              const shown = collapsed ? list.slice(0, COLLAPSE_THRESHOLD) : list;
              const allChecked = list.every((p) => checked.has(p.id));
              const grantedCount = list.filter((p) => grantTotal(p) > 0).length;
              return (
                <div key={group}>
                  <div
                    className="flex items-center gap-2 px-4 pt-3 pb-1.5 cursor-pointer select-none bg-gray-50/60"
                    onClick={() => toggleGroup(list, !allChecked)}
                  >
                    <input
                      type="checkbox"
                      checked={allChecked}
                      onChange={(e) => toggleGroup(list, e.target.checked)}
                      onClick={(e) => e.stopPropagation()}
                      className="rounded border-gray-300 text-indigo-600 focus:ring-indigo-400"
                    />
                    <span className="text-[11px] font-medium text-gray-500">
                      {PERMISSION_GROUP_LABELS[group as keyof typeof PERMISSION_GROUP_LABELS] ?? group}
                      <span className="text-gray-400 font-normal ml-1">
                        {list.length} 项，已授权 {grantedCount} 项
                      </span>
                    </span>
                  </div>

                  {shown.map((p) => {
                    const total = grantTotal(p);
                    const tags = [
                      ...p.users.map((u) => ({ type: 'user' as const, id: u.id, name: u.name || u.id, level: u.level })),
                      ...p.roles.map((r) => ({ type: 'role' as const, id: r.id, name: r.name || r.id, level: r.level })),
                      ...p.departments.map((d) => ({ type: 'department' as const, id: d.id, name: d.name || d.id, level: d.level })),
                    ];
                    return (
                      <div key={p.id} className="px-4 py-2 hover:bg-gray-50/70 border-b border-gray-50 last:border-0">
                        <div className="flex items-start gap-2 cursor-pointer" onClick={() => toggleCheck(p.id)}>
                          <input
                            type="checkbox"
                            checked={checked.has(p.id)}
                            onChange={() => toggleCheck(p.id)}
                            onClick={(e) => e.stopPropagation()}
                            className="mt-0.5 rounded border-gray-300 text-indigo-600 focus:ring-indigo-400"
                          />
                          <div className="min-w-0 flex-1">
                            <div className="flex items-baseline gap-1.5 flex-wrap">
                              <span className="text-xs font-medium text-gray-800">
                                {i18nText(p.label, 'zh', p.id)}
                              </span>
                              <span className="text-[10px] text-gray-400 font-mono">{p.id}</span>
                              {p.default === 'user' && (
                                <span className="text-[10px] text-emerald-600">默认授权</span>
                              )}
                            </div>
                            {p.description && (
                              <div className="text-[11px] text-gray-400 mt-0.5 leading-relaxed">
                                {i18nText(p.description, 'zh', '')}
                              </div>
                            )}

                            <div className="flex items-center gap-1.5 flex-wrap mt-1.5">
                              {total === 0 ? (
                                <span className="text-[10px] text-gray-300">未授权</span>
                              ) : (
                                tags.map((t) => (
                                  <span
                                    key={`${t.type}-${t.id}`}
                                    className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-gray-100 text-[10px] text-gray-600"
                                  >
                                    {t.name}
                                    {t.level === 'admin' && <span className="text-amber-600">管理</span>}
                                    <button
                                      onClick={(e) => { e.preventDefault(); revoke(p.id, t.type, t.id); }}
                                      disabled={saving}
                                      title="撤销"
                                      className="text-gray-400 hover:text-red-500 leading-none"
                                    >
                                      ×
                                    </button>
                                  </span>
                                ))
                              )}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}

                  {collapsed && (
                    <button
                      onClick={() => setExpanded((s) => ({ ...s, [group]: true }))}
                      className="w-full text-[11px] text-indigo-600 hover:bg-indigo-50 py-1.5"
                    >
                      还有 {list.length - COLLAPSE_THRESHOLD} 项，展开全部
                    </button>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
