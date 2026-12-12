'use client';

/**
 * 自定义侧边栏：调整功能面板的顺序 / 分组 / 显示，以及应用菜单。
 *
 * 布局要点：
 * - 单一滚动区（不再上下两块各自滚动）
 * - 每行 44px，左侧拖拽手柄，中间图标 + 名称，右侧分组输入 + 开关
 * - 应用面板按所属应用分组，跟随在功能面板之后
 */
import { KubaiPanelIcon } from '@/components/kubaiIcons';
import IconPicker from '@/components/IconPicker';
import { ChevronDown, ChevronUp, GripVertical, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '@/i18n';
import type { SidebarPanel } from '@/hooks/useSidebar';

interface Props {
  panels: SidebarPanel[];
  onSave: (panels: SidebarPanel[]) => void;
  onReset: () => void;
  onClose: () => void;
  isAdmin?: boolean;
}

type Category = 'system' | 'builtin' | 'third_party';

const CAPS: Record<Category, { rename: boolean; reicon: boolean; regroup: boolean; reorder: boolean; hide: boolean; uninstall: boolean }> = {
  system: { rename: false, reicon: false, regroup: false, reorder: false, hide: false, uninstall: false },
  builtin: { rename: true, reicon: true, regroup: true, reorder: true, hide: true, uninstall: false },
  third_party: { rename: true, reicon: true, regroup: true, reorder: true, hide: true, uninstall: true },
};

function getCaps(p: SidebarPanel) {
  const cat = (p.category as Category) ?? (p.isBuiltin ? 'system' : 'builtin');
  return CAPS[cat] ?? CAPS['builtin'];
}

const APP_HUB_IDS = ['app-store', 'appstore', 'installed', 'installed-apps'];

export default function SidebarCustomizeModal({ panels, onSave, onReset, onClose, isAdmin }: Props) {
  const { t } = useI18n();
  const isAppLike = (p: SidebarPanel) => !!p.sourceAppId || APP_HUB_IDS.includes(p.id);

  const [items, setItems] = useState<SidebarPanel[]>(() =>
    panels.filter((p) => !isAppLike(p)).map((p, i) => ({ ...p, sortOrder: i })),
  );
  const [apps, setApps] = useState<SidebarPanel[]>(() =>
    panels.filter(isAppLike).map((p, i) => ({ ...p, sortOrder: i })),
  );
  const [uninstallTarget, setUninstallTarget] = useState<SidebarPanel | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [pickerFor, setPickerFor] = useState<string | null>(null);

  const update = (id: string, patch: Partial<SidebarPanel>) => {
    setItems((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  };

  const updateApp = (id: string, patch: Partial<SidebarPanel>) => {
    setApps((prev) => prev.map((p) => (p.id === id ? { ...p, ...patch } : p)));
  };

  const appGroups = (() => {
    const map = new Map<string, SidebarPanel[]>();
    for (const p of apps) {
      const key = p.sourceAppId || 'other';
      if (!map.has(key)) map.set(key, []);
      map.get(key)!.push(p);
    }
    return [...map.entries()].map(([id, list]) => ({
      id,
      name: list[0].name?.split('·')[0]?.trim() || '应用',
      panels: list,
    }));
  })();

  const reorderTo = (from: number, to: number) => {
    if (from === to) return;
    if (!getCaps(items[from]).reorder) return;
    const next = [...items];
    const [moved] = next.splice(from, 1);
    next.splice(to, 0, moved);
    setItems(next.map((p, i) => ({ ...p, sortOrder: i })));
  };

  const moveApp = (appId: string, idx: number, dir: -1 | 1) => {
    const group = appGroups.find((g) => g.id === appId);
    if (!group) return;
    const target = idx + dir;
    if (target < 0 || target >= group.panels.length) return;
    const a = group.panels[idx];
    const b = group.panels[target];
    setApps((prev) =>
      prev
        .map((p) => (p.id === a.id ? { ...p, sortOrder: b.sortOrder } : p.id === b.id ? { ...p, sortOrder: a.sortOrder } : p))
        .sort((x, y) => x.sortOrder - y.sortOrder),
    );
  };

  const panelName = (p: SidebarPanel) => {
    const key = `nav.panel.${p.id}`;
    const translated = t(key);
    return translated !== key ? translated : p.name;
  };

  const handleSave = () => {
    onSave([
      ...items.map((p, i) => ({ ...p, sortOrder: i })),
      ...apps.map((p, i) => ({ ...p, sortOrder: items.length + i })),
    ]);
    onClose();
  };

  const handleReset = () => {
    onReset();
    onClose();
  };

  const confirmUninstall = async () => {
    if (!uninstallTarget?.sourceAppId) return;
    try {
      const token = typeof window !== 'undefined' ? localStorage.getItem('jz_token') : null;
      await fetch(`/api/app-store/apps/${uninstallTarget.sourceAppId}`, {
        method: 'DELETE',
        headers: token ? { Authorization: `Bearer ${token}` } : {},
      });
      setApps((prev) => prev.filter((p) => p.sourceAppId !== uninstallTarget.sourceAppId));
    } catch {}
    setUninstallTarget(null);
  };

  /** 一行：手柄 + 图标 + 名称 + 分组 + 开关 */
  const row = (
    p: SidebarPanel,
    opts: { draggable?: boolean; idx?: number; onUp?: () => void; onDown?: () => void; canUp?: boolean; canDown?: boolean; onChange?: (patch: Partial<SidebarPanel>) => void },
  ) => {
    const caps = getCaps(p);
    const locked = !caps.regroup && !caps.hide;
    return (
      <div
        key={p.id}
        data-kubai-trigger
        draggable={opts.draggable && !locked}
        onDragStart={(e) => {
          if (!opts.draggable || locked) return;
          setDragIdx(opts.idx!);
          e.dataTransfer.effectAllowed = 'move';
        }}
        onDragOver={(e) => {
          if (dragIdx === null || opts.idx === undefined) return;
          e.preventDefault();
          if (dragIdx !== opts.idx) {
            reorderTo(dragIdx, opts.idx);
            setDragIdx(opts.idx);
          }
        }}
        onDrop={(e) => { e.preventDefault(); setDragIdx(null); }}
        onDragEnd={() => setDragIdx(null)}
        className={`group flex items-center gap-2 h-11 px-2 rounded-lg hover:bg-gray-50 transition-colors ${
          dragIdx === opts.idx ? 'bg-indigo-50/60 ring-1 ring-indigo-300' : ''
        }`}
      >
        {/* 拖拽手柄 */}
        {opts.draggable ? (
          <span className="w-4 shrink-0 text-gray-300 group-hover:text-gray-400 cursor-grab active:cursor-grabbing">
            <GripVertical size={14} strokeWidth={2} />
          </span>
        ) : (
          <span className="w-4 shrink-0" />
        )}

        {/* 图标：点击更换 */}
        <button
          type="button"
          onClick={() => caps.reicon && setPickerFor(p.id)}
          disabled={!caps.reicon}
          title={caps.reicon ? '更换图标' : '不可修改'}
          className={`w-7 h-7 shrink-0 flex items-center justify-center rounded-md text-gray-500 transition-colors ${
            caps.reicon ? 'hover:bg-indigo-50 hover:text-indigo-600 cursor-pointer' : 'cursor-default'
          }`}
        >
          <KubaiPanelIcon icon={p.icon} size={18} />
        </button>

        {/* 名称 */}
        <span className="text-[13px] flex-1 min-w-0 truncate text-gray-700">{panelName(p)}</span>

        {/* 分组 */}
        <input
          value={p.groupName}
          onChange={(e) => opts.onChange?.({ groupName: e.target.value })}
          disabled={!caps.regroup}
          placeholder="分组"
          className={`w-[70px] shrink-0 text-[11px] px-2 py-1 rounded-md border text-center placeholder:text-gray-300 focus:outline-none focus:border-indigo-400 ${
            caps.regroup ? 'border-gray-200 bg-white' : 'border-transparent bg-transparent text-gray-300 cursor-default'
          }`}
        />

        {/* 排序（应用组内用） */}
        {opts.onUp && (
          <span className="flex items-center shrink-0">
            <button
              onClick={opts.onUp}
              disabled={!opts.canUp}
              className="w-5 h-5 flex items-center justify-center rounded text-gray-300 hover:bg-gray-200 hover:text-gray-600 disabled:opacity-30"
              title="上移"
            >
              <ChevronUp size={12} strokeWidth={2.5} />
            </button>
            <button
              onClick={opts.onDown}
              disabled={!opts.canDown}
              className="w-5 h-5 flex items-center justify-center rounded text-gray-300 hover:bg-gray-200 hover:text-gray-600 disabled:opacity-30"
              title="下移"
            >
              <ChevronDown size={12} strokeWidth={2.5} />
            </button>
          </span>
        )}

        {/* 显示开关 */}
        <button
          onClick={() => caps.hide && opts.onChange?.({ visible: !p.visible })}
          disabled={!caps.hide}
          role="switch"
          aria-checked={p.visible}
          title={p.visible ? '显示中' : '已隐藏'}
          className={`w-8 h-[18px] shrink-0 rounded-full relative transition-colors ${
            p.visible ? 'bg-indigo-500' : 'bg-gray-200'
          } ${!caps.hide ? 'opacity-40' : 'cursor-pointer'}`}
        >
          <span className={`absolute top-[2px] w-[14px] h-[14px] rounded-full bg-white shadow-sm transition-all ${p.visible ? 'left-[16px]' : 'left-[2px]'}`} />
        </button>

        {/* 卸载（仅管理员 + 可卸载） */}
        {caps.uninstall && isAdmin ? (
          <button
            onClick={() => setUninstallTarget(p)}
            className="w-6 h-6 shrink-0 rounded text-gray-300 hover:text-red-500 hover:bg-red-50 flex items-center justify-center"
            title="卸载应用"
          >
            <Trash2 size={13} strokeWidth={1.8} />
          </button>
        ) : (
          <span className="w-6 shrink-0" />
        )}
      </div>
    );
  };

  return (
    <>
      <div className="fixed inset-0 bg-black/30 flex items-center justify-center z-50" onMouseDown={onClose}>
        <div
          className="bg-white rounded-xl shadow-xl w-[460px] max-h-[82vh] flex flex-col"
          onMouseDown={(e) => e.stopPropagation()}
        >
          {/* 标题 */}
          <div className="px-5 h-12 flex items-center border-b border-gray-100 shrink-0">
            <h3 className="text-sm font-semibold text-gray-800 flex-1">自定义侧边栏</h3>
            <button onClick={onClose} className="text-gray-400 hover:text-gray-600" aria-label="关闭">
              <span className="text-lg leading-none">×</span>
            </button>
          </div>

          {/* 单一滚动区 */}
          <div className="flex-1 min-h-0 overflow-y-auto px-3 py-2">
            <div className="space-y-0.5">
              {items.map((p, idx) => row(p, {
                draggable: true,
                idx,
                onChange: (patch) => update(p.id, patch),
              }))}
            </div>

            {appGroups.length > 0 && (
              <>
                <div className="flex items-center gap-2 px-2 pt-4 pb-1.5">
                  <span className="text-[11px] font-medium text-gray-400">应用</span>
                  <span className="flex-1 h-px bg-gray-100" />
                </div>
                {appGroups.map((g) => (
                  <div key={g.id} className="mb-1">
                    <div className="px-2 py-1 text-[11px] text-gray-400 truncate">{g.name}</div>
                    {g.panels.map((p, i) =>
                      row(p, {
                        onUp: () => moveApp(g.id, i, -1),
                        onDown: () => moveApp(g.id, i, 1),
                        canUp: i > 0,
                        canDown: i < g.panels.length - 1,
                        onChange: (patch) => updateApp(p.id, patch),
                      }),
                    )}
                  </div>
                ))}
              </>
            )}
          </div>

          {/* 底部 */}
          <div className="px-4 h-14 flex items-center justify-between border-t border-gray-100 shrink-0">
            <button onClick={handleReset} className="text-xs text-gray-400 hover:text-gray-600 px-2 py-1 rounded hover:bg-gray-50">
              恢复默认
            </button>
            <div className="flex items-center gap-2">
              <button onClick={onClose} className="text-xs px-4 py-1.5 rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">
                取消
              </button>
              <button onClick={handleSave} className="text-xs px-4 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium">
                保存
              </button>
            </div>
          </div>
        </div>
      </div>

      {/* 图标选择器 */}
      {pickerFor && (
        <IconPicker
          value={[...items, ...apps].find((x) => x.id === pickerFor)?.icon}
          onPick={(icon) => {
            if (items.some((x) => x.id === pickerFor)) update(pickerFor, { icon });
            else updateApp(pickerFor, { icon });
          }}
          onClose={() => setPickerFor(null)}
        />
      )}

      {/* 卸载确认 */}
      {uninstallTarget && (
        <div className="fixed inset-0 z-[70] flex items-center justify-center bg-black/30" onMouseDown={() => setUninstallTarget(null)}>
          <div className="bg-white rounded-xl shadow-xl w-[320px] p-5" onMouseDown={(e) => e.stopPropagation()}>
            <div className="text-sm font-medium text-gray-800 mb-2">卸载应用</div>
            <p className="text-xs text-gray-500 mb-4">
              确定卸载「{uninstallTarget.name}」？该应用的侧栏入口会被移除。
            </p>
            <div className="flex justify-end gap-2">
              <button onClick={() => setUninstallTarget(null)} className="text-xs px-3 py-1.5 rounded-lg border border-gray-200 text-gray-600">
                取消
              </button>
              <button onClick={confirmUninstall} className="text-xs px-3 py-1.5 rounded-lg bg-red-500 hover:bg-red-600 text-white">
                卸载
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
