'use client';

/**
 * 系统外观（系统级配置，仅系统管理员 / cfg:appearance 授权可见）。
 *
 * 管理全局共享的平台图标库：
 *  - 系统默认图标（icon-registry 内置 40 个，值 kubai:<name>）：只读展示，不允许卸载；
 *  - 应用来源已载入图标（jz_icon_library，source_app_id 非空，值 lib:<id>）：
 *    支持按来源应用筛选、搜索、多选后批量卸载；
 *  - 卸载后引用处由 LibIcon / Icon 回落系统默认图标，不会留空；
 *  - 接口层再以 source_app_id IS NOT NULL 兜底，系统默认图标不可被删除。
 */
import { useEffect, useMemo, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { LibIcon } from '@/components/LibIcon';
import { PICKER_ICONS } from '@/components/IconPicker';
import { alertError, alertSuccess, confirmDialog } from '@/components/AppDialog';
import {
  batchDeleteIconLibraryItems,
  loadIconLibrary,
  useIconLibrary,
  type IconLibItem,
} from '@/lib/icon-library';

const MAX_SHOW = 600;

function appLabel(it: IconLibItem): string {
  return it.sourceAppName || it.sourceAppId || '未知来源';
}

export default function SystemAppearancePanel() {
  const { items } = useIconLibrary();
  const [q, setQ] = useState('');
  const [source, setSource] = useState('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  useEffect(() => { void loadIconLibrary(true); }, []);

  /** 应用来源图标（source_app_id 非空）：可卸载 */
  const appItems = useMemo(() => items.filter((it) => !!it.sourceAppId), [items]);
  /** 其他库内图标（无来源）：不可卸载，只读 */
  const otherItems = useMemo(() => items.filter((it) => !it.sourceAppId), [items]);

  const sources = useMemo(() => {
    const m = new Map<string, { id: string; label: string; count: number }>();
    for (const it of appItems) {
      if (!it.sourceAppId) continue;
      const cur = m.get(it.sourceAppId);
      if (cur) cur.count += 1;
      else m.set(it.sourceAppId, { id: it.sourceAppId, label: appLabel(it), count: 1 });
    }
    return Array.from(m.values());
  }, [appItems]);

  const kw = q.trim().toLowerCase();
  const matchedApps = useMemo(() => appItems.filter((it) => {
    if (source !== 'all' && it.sourceAppId !== source) return false;
    if (!kw) return true;
    return it.name.toLowerCase().includes(kw)
      || (it.zhName || '').toLowerCase().includes(kw)
      || it.style.toLowerCase().includes(kw)
      || appLabel(it).toLowerCase().includes(kw);
  }), [appItems, source, kw]);

  // 库变化后清理已不存在的选中项
  useEffect(() => {
    setSelected((prev) => {
      if (!prev.size) return prev;
      const alive = new Set(appItems.map((it) => it.id));
      const next = new Set(Array.from(prev).filter((id) => alive.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [appItems]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const selectMatched = () => {
    setSelected((prev) => {
      const next = new Set(prev);
      matchedApps.forEach((it) => next.add(it.id));
      return next;
    });
  };

  const doRemove = async () => {
    const ids = Array.from(selected).filter((id) => appItems.some((it) => it.id === id));
    if (!ids.length) { setMsg('请先勾选需要卸载的应用来源图标'); return; }
    const ok = await confirmDialog(
      `将卸载所选 ${ids.length} 个应用来源图标。\n已引用这些图标的位置会自动回落为系统默认图标；需要时可重新从应用载入。\n系统默认图标不受影响，不可卸载。`,
      { title: '卸载图标', confirmText: '卸载', danger: true },
    );
    if (!ok) return;
    setBusy(true);
    setMsg('');
    try {
      const res = await batchDeleteIconLibraryItems(ids);
      setSelected(new Set());
      const skipped = res?.skipped?.length || 0;
      setMsg(`已卸载 ${res.removed} 个应用来源图标${skipped ? `，跳过 ${skipped} 个不可卸载项` : ''}；引用处已回落系统默认图标`);
      alertSuccess(`已卸载 ${res.removed} 个图标`);
      void loadIconLibrary(true);
    } catch (e: any) {
      const text = e?.message || '卸载失败';
      setMsg(text);
      alertError(text);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* ── 标题与统计 ─────────────────────────────── */}
      <div className="border border-gray-200 rounded-lg p-4">
        <div className="flex items-start justify-between gap-4">
          <div className="min-w-0">
            <h3 className="text-sm font-semibold text-gray-800">图标库管理</h3>
            <p className="text-xs text-gray-400 mt-1 leading-relaxed">
              平台图标库为系统级全局配置，对所有用户生效。系统默认图标只读、不允许卸载；
              从应用载入的图标可按来源筛选并批量卸载，卸载后引用处自动回落系统默认图标。
            </p>
          </div>
          <div className="flex gap-2 shrink-0">
            <div className="px-3 py-1.5 rounded-lg bg-gray-50 border border-gray-200 text-xs text-gray-600 whitespace-nowrap">
              系统默认 <b className="text-gray-800">{PICKER_ICONS.length}</b>
            </div>
            <div className="px-3 py-1.5 rounded-lg bg-indigo-50 border border-indigo-100 text-xs text-indigo-700 whitespace-nowrap">
              应用来源 <b>{appItems.length}</b>
            </div>
          </div>
        </div>
      </div>

      {/* ── 系统默认图标（只读，固定展示，不允许卸载） ── */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <div className="text-[12px] font-medium text-gray-700">
            系统默认图标 <span className="text-gray-400 font-normal">（只读，不允许卸载）</span>
          </div>
          <div className="text-[11px] text-gray-400">共 {PICKER_ICONS.length} 个</div>
        </div>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(46px,1fr))] gap-1.5 rounded-lg border border-gray-100 bg-gray-50/50 p-2">
          {PICKER_ICONS.map((n) => (
            <div
              key={n}
              title={`${n} · 系统默认图标，不可卸载`}
              className="h-10 rounded-lg bg-white border border-gray-100 flex items-center justify-center text-gray-400 cursor-not-allowed select-none"
            >
              <Icon name={n} size={18} />
            </div>
          ))}
        </div>
        <p className="mt-1.5 text-[11px] text-gray-400">系统默认图标由平台内置，不可勾选、不可卸载；接口层同样会拒绝删除。</p>
      </div>

      {/* ── 筛选与批量操作（应用来源） ──────────────── */}
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索应用来源图标（名称 / 中文名 / 风格 / 来源应用）"
          className="w-72 px-3 py-1.5 text-xs border border-gray-200 rounded-lg focus:outline-none focus:border-indigo-400"
        />
        <select
          value={source}
          onChange={(e) => setSource(e.target.value)}
          className="px-2.5 py-1.5 text-xs border border-gray-200 rounded-lg bg-white text-gray-700 focus:outline-none focus:border-indigo-400"
        >
          <option value="all">全部来源应用（{appItems.length}）</option>
          {sources.map((s) => (
            <option key={s.id} value={s.id}>{s.label}（{s.count}）</option>
          ))}
        </select>
        <button
          type="button"
          onClick={selectMatched}
          disabled={!matchedApps.length}
          className="px-2.5 py-1.5 text-xs rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40"
        >
          全选当前结果
        </button>
        <button
          type="button"
          onClick={() => setSelected(new Set())}
          disabled={!selected.size}
          className="px-2.5 py-1.5 text-xs rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50 disabled:opacity-40"
        >
          清空选择
        </button>
        <div className="ml-auto flex items-center gap-2">
          <span className="text-xs text-gray-500">已选 <b className="text-gray-800">{selected.size}</b> 个</span>
          <button
            type="button"
            onClick={doRemove}
            disabled={busy || !selected.size}
            className="px-3 py-1.5 text-xs rounded-lg text-white font-medium bg-red-600 hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            {busy ? '卸载中…' : '卸载所选'}
          </button>
        </div>
      </div>

      {msg && <p className="text-xs text-amber-600">{msg}</p>}

      {/* ── 应用来源图标（可卸载） ──────────────────── */}
      <div>
        <div className="flex items-center justify-between mb-2">
          <div className="text-[12px] font-medium text-gray-700">
            应用来源图标 <span className="text-gray-400 font-normal">（可多选批量卸载）</span>
          </div>
          <div className="text-[11px] text-gray-400">显示 {Math.min(matchedApps.length, MAX_SHOW)} / 共 {matchedApps.length} 个</div>
        </div>
        {matchedApps.length === 0 ? (
          <div className="rounded-lg border border-dashed border-gray-200 py-8 text-center text-xs text-gray-400">
            {appItems.length
              ? '没有匹配的图标'
              : '图标库还没有应用来源图标。去应用（如「皮肤工作室」）里多选图标 → 加入图标库。'}
          </div>
        ) : (
          <div className="grid grid-cols-[repeat(auto-fill,minmax(170px,1fr))] gap-2">
            {matchedApps.slice(0, MAX_SHOW).map((it) => {
              const on = selected.has(it.id);
              return (
                <label
                  key={it.id}
                  title={`${it.zhName ? it.zhName + '（' + it.name + '）' : it.name} · ${it.style} · 来源：${appLabel(it)}`}
                  className={`flex items-center gap-2 rounded-lg border px-2.5 py-2 cursor-pointer transition-colors ${
                    on ? 'border-indigo-400 bg-indigo-50/60' : 'border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <input
                    type="checkbox"
                    checked={on}
                    onChange={() => toggle(it.id)}
                    className="accent-indigo-600 shrink-0"
                  />
                  <span className="w-7 h-7 rounded-md bg-gray-50 border border-gray-100 flex items-center justify-center shrink-0">
                    <LibIcon id={it.id} size={18} />
                  </span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-xs text-gray-700 truncate">{it.zhName || it.name}</span>
                    <span className="block text-[10px] text-gray-400 truncate">{it.style} · {appLabel(it)}</span>
                  </span>
                </label>
              );
            })}
          </div>
        )}
        {matchedApps.length > MAX_SHOW && (
          <p className="mt-2 text-gray-400" style={{ fontSize: 10 }}>
            结果较多，只显示前 {MAX_SHOW} 个，可用搜索或来源筛选缩小范围后再全选。
          </p>
        )}
      </div>

      {/* ── 其他库内图标（无来源，只读） ────────────── */}
      {otherItems.length > 0 && (
        <div>
          <div className="flex items-center justify-between mb-2">
            <div className="text-[12px] font-medium text-gray-700">
              其他库内图标 <span className="text-gray-400 font-normal">（无应用来源，只读）</span>
            </div>
            <div className="text-[11px] text-gray-400">共 {otherItems.length} 个</div>
          </div>
          <div className="grid grid-cols-[repeat(auto-fill,minmax(46px,1fr))] gap-1.5">
            {otherItems.map((it) => (
              <div
                key={it.id}
                title={`${it.zhName || it.name} · 不可卸载`}
                className="h-10 rounded-lg bg-gray-50 border border-gray-100 flex items-center justify-center text-gray-400 cursor-not-allowed select-none"
              >
                <LibIcon id={it.id} size={18} />
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
