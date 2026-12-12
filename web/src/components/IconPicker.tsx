'use client';

/**
 * 图标选择器：给侧边栏面板换图标用。
 *
 * 图标源有两级：
 *   1. 装了「Kubai 图标库」应用时，用它的全量图标（1438 个），可搜索；
 *   2. 未装时回落到内置的 40 个常用图标。
 *
 * 两点实现注意：
 *   - 用 createPortal 挂到 body。父容器（抽屉/弹窗）通常带 transform，
 *     会让子元素的 position:fixed 相对父元素定位，弹窗就会偏到一边。
 *   - 一次性最多渲染 240 个格子，避免上千个 SVG 同时挂载卡住输入框。
 */
import { useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@/components/ui/Icon';

/** 内置兜底图标（名称必须存在于 lib/icon-registry 的 BY_NAME） */
export const PICKER_ICONS = [
  'chart-line', 'chart-column', 'trending-up', 'link-2', 'zap', 'bot',
  'layout-grid', 'settings', 'folder', 'file-text', 'clipboard-list', 'hash',
  'users', 'brain', 'sparkles', 'wand', 'library', 'book-open',
  'messages-square', 'bell', 'mail', 'globe', 'package', 'shopping-cart',
  'coins', 'factory', 'image', 'share-2', 'download', 'upload',
  'palette', 'paintbrush', 'wrench', 'calculator', 'smartphone', 'history',
  'circle-check', 'lightbulb', 'info', 'search',
];

const MAX_CELLS = 240;

/** 可用图标源：装了扩展图标包就用全量，否则回落到内置 */
function readSource(): string[] {
  if (typeof window === 'undefined') return PICKER_ICONS;
  const ext = (window as any).__JZ_EXT_ICONS__;
  const names = ext?.names;
  if (Array.isArray(names) && names.length > PICKER_ICONS.length) return names as string[];
  return PICKER_ICONS;
}

export interface IconPickerProps {
  value?: string | null;
  onPick: (icon: string) => void;
  onClose: () => void;
}

export default function IconPicker({ value, onPick, onClose }: IconPickerProps) {
  const [q, setQ] = useState('');
  const [source] = useState<string[]>(readSource);

  const matched = useMemo(() => {
    const kw = q.trim().toLowerCase();
    if (!kw) return source;
    return source.filter((n) => n.toLowerCase().includes(kw));
  }, [q, source]);

  const list = matched.slice(0, MAX_CELLS);
  const current = value?.startsWith('kubai:') ? value.slice(6) : '';

  if (typeof document === 'undefined') return null;

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center" onMouseDown={onClose}>
      <div className="absolute inset-0 bg-black/20" />
      <div
        className="relative bg-white rounded-xl shadow-xl w-[420px] p-4"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between mb-3">
          <span className="text-sm font-medium text-gray-800">选择图标</span>
          <span className="text-xs text-gray-400 mr-2">
            共 {matched.length} 个
          </span>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-600">
            <Icon name="x" size={14} />
          </button>
        </div>

        <input
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="搜索图标名，如 search / user / chart"
          autoFocus
          className="w-full mb-3 px-2.5 py-1.5 text-xs border border-gray-200 rounded-lg focus:outline-none focus:border-indigo-400"
        />

        <div className="grid grid-cols-10 gap-1.5 max-h-[300px] overflow-y-auto">
          {list.map((name) => {
            const active = current === name;
            return (
              <button
                key={name}
                title={name}
                onClick={() => { onPick(`kubai:${name}`); onClose(); }}
                className={`w-9 h-9 rounded-lg flex items-center justify-center transition-colors ${
                  active ? 'bg-indigo-50 text-indigo-600 ring-1 ring-indigo-400' : 'text-gray-500 hover:bg-gray-100 hover:text-gray-700'
                }`}
              >
                <Icon name={name} size={18} />
              </button>
            );
          })}
          {list.length === 0 && (
            <div className="col-span-10 py-8 text-center text-xs text-gray-400">没有匹配的图标</div>
          )}
        </div>

        {matched.length > MAX_CELLS && (
          <p className="mt-2 text-gray-400" style={{ fontSize: 10 }}>
            结果较多，只显示前 {MAX_CELLS} 个，输入关键字可继续缩小范围
          </p>
        )}
      </div>
    </div>,
    document.body,
  );
}
