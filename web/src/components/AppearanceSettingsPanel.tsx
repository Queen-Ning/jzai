'use client';

/**
 * 外观设置：图标风格 / 配色 / 粗细 / 尺寸 / 动效，以及主题色。
 *
 * 交互约定：面板内的调整只写「草稿」，预览区实时反映草稿；
 * 点「确定」才写入全局并关闭，点右上角 × 或遮罩则完全丢弃。
 */
import { useEffect, useState } from 'react';
import { Icon, colorForIcon } from '@/components/ui/Icon';
import { DEFAULT_ICON_SETTINGS, loadIconSettings, saveIconSettings, type IconSettings } from '@/components/ui/IconStyle';
import type { IconVariant } from '@/lib/icon-registry';
import { THEMES, THEME_KEY, paletteFromHex, paletteOf, commitTheme } from '@/lib/theme-color';
import { getAppearanceTheme, setAppearanceTheme, type AppearanceTheme } from '@/lib/dashboard-theme';

const VARIANTS: Array<{ key: IconVariant; label: string }> = [
  { key: 'outline', label: '线稿' },
  { key: 'line-duo', label: '双色' },
  { key: 'fill', label: '实心' },
  { key: 'solid-tint', label: '淡彩' },
];

const TRIGGERS: Array<{ key: 'none' | 'hover' | 'parent'; label: string }> = [
  { key: 'none', label: '关闭' },
  { key: 'hover', label: '悬停图标' },
  { key: 'parent', label: '跟随父级' },
];


export interface AppearanceSettingsPanelProps {
  onClose?: () => void;
}

export default function AppearanceSettingsPanel({ onClose }: AppearanceSettingsPanelProps) {
  const [draft, setDraft] = useState<IconSettings>(() => loadIconSettings());
  const [themeKey, setThemeKey] = useState('indigo');
  const [customHex, setCustomHex] = useState<string | null>(null);
  const [appearance, setAppearance] = useState<AppearanceTheme>('light');

  useEffect(() => {
    let saved = 'indigo';
    try {
      saved = localStorage.getItem(THEME_KEY) || 'indigo';
    } catch {}
    if (saved.startsWith('custom:')) {
      setCustomHex(saved.slice(7));
      setThemeKey('custom');
    } else {
      setThemeKey(saved);
    }
    setDraft(loadIconSettings());
    // 全局只剩浅/深两档；历史存过 system 的归到深色，避免两个按钮都不选中
    const appearanceSaved = getAppearanceTheme();
    setAppearance(appearanceSaved === 'system' ? 'dark' : appearanceSaved);
  }, []);

  /** 草稿对应的调色板：预览区用它渲染，不动全局变量 */
  const draftPalette =
    themeKey === 'custom' && customHex
      ? paletteFromHex(customHex) ?? THEMES[0].palette
      : THEMES.find((t) => t.key === themeKey)?.palette ?? THEMES[0].palette;

  const previewMain = draftPalette[600];
  const previewSoft = draftPalette[50];

  const iconColor = (name: string) => (draft.colorMode === 'colorful' ? colorForIcon(name) : previewMain);

  const confirm = () => {
    saveIconSettings(draft);
    commitTheme(themeKey === 'custom' && customHex ? `custom:${customHex}` : themeKey);
    setAppearanceTheme(appearance);
    onClose?.();
  };

  const reset = () => {
    setDraft(DEFAULT_ICON_SETTINGS);
    setThemeKey('indigo');
    setCustomHex(null);
  };

  return (
    <div className="h-full flex flex-col">
      <div className="flex-1 min-h-0 overflow-y-auto px-5 pt-4">
        {/* ── 图标风格（含配色） ───────────────────── */}
        <div className="mb-5">
          <div className="text-[12px] font-medium text-gray-700 mb-2">图标风格</div>
          <div className="grid grid-cols-4 gap-2">
            {VARIANTS.map((v) => {
              const active = draft.variant === v.key;
              return (
                <button
                  key={v.key}
                  onClick={() => setDraft((d) => ({ ...d, variant: v.key }))}
                  className={`rounded-lg border py-1.5 transition-colors ${
                    active ? 'border-indigo-500 bg-indigo-50/60' : 'border-gray-200 hover:border-gray-300'
                  }`}
                >
                  <div className="h-9 flex items-center justify-center">
                    {/* 样式示例固定用已应用的主题色：改主题色时这里不闪，点确定后统一变 */}
                    <Icon name="folder" size={26} variant={v.key} strokeWidth={draft.strokeWidth} color="var(--jz-color-indigo-600, #4f46e5)" />
                  </div>
                  <div className={`text-[11px] ${active ? 'text-indigo-700 font-medium' : 'text-gray-600'}`}>{v.label}</div>
                </button>
              );
            })}
          </div>

          <div className="grid grid-cols-2 gap-2 mt-2">
            {([
              { key: 'inherit', label: '跟随文字' },
              { key: 'colorful', label: '多彩' },
            ] as const).map((m) => {
              const active = draft.colorMode === m.key;
              return (
                <button
                  key={m.key}
                  onClick={() => setDraft((d) => ({ ...d, colorMode: m.key }))}
                  className={`py-2.5 rounded-lg border text-[12px] transition-colors ${
                    active ? 'border-indigo-500 bg-indigo-50/60 text-indigo-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-gray-300'
                  }`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* ── 粗细 + 尺寸 ─────────────────────────── */}
        <div className="grid grid-cols-2 gap-4 mb-5">
          <div>
            <div className="flex items-baseline justify-between mb-1">
              <span className="text-[12px] font-medium text-gray-700">描边</span>
              <span className="text-[11px] text-gray-400 tabular-nums">{draft.strokeWidth.toFixed(1)}</span>
            </div>
            <input
              type="range"
              min={1}
              max={2}
              step={0.1}
              value={draft.strokeWidth}
              onChange={(e) => setDraft((d) => ({ ...d, strokeWidth: Number(e.target.value) }))}
              className="w-full accent-indigo-600"
            />
          </div>
          <div>
            <div className="flex items-baseline justify-between mb-1">
              <span className="text-[12px] font-medium text-gray-700">尺寸</span>
              <span className="text-[11px] text-gray-400 tabular-nums">{Math.round(draft.scale * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.8}
              max={1.4}
              step={0.05}
              value={draft.scale}
              onChange={(e) => setDraft((d) => ({ ...d, scale: Number(e.target.value) }))}
              className="w-full accent-indigo-600"
            />
          </div>
        </div>

        {/* ── 动效 ─────────────────────────────────── */}
        <div className="mb-5">
          <div className="text-[12px] font-medium text-gray-700 mb-2">图标动效</div>
          <div className="grid grid-cols-3 gap-2">
            {TRIGGERS.map((tr) => {
              const active = draft.trigger === tr.key;
              return (
                <button
                  key={tr.key}
                  onClick={() => setDraft((d) => ({ ...d, trigger: tr.key }))}
                  className={`py-2.5 rounded-lg border text-[12px] transition-colors ${
                    active ? 'border-indigo-500 bg-indigo-50/60 text-indigo-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-gray-300'
                  }`}
                >
                  {tr.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* ── 主题色 ───────────────────────────────── */}
        <div className="mb-5">
          <div className="text-[12px] font-medium text-gray-700 mb-2">主题色</div>
          <div className="flex flex-wrap gap-1.5">
            {THEMES.map((t) => (
              <button
                key={t.key}
                type="button"
                title={t.label}
                aria-label={t.label}
                onClick={() => setThemeKey(t.key)}
                className={`w-7 h-7 rounded-md transition-all ${
                  themeKey === t.key ? 'ring-2 ring-offset-1 ring-gray-400' : 'hover:scale-110'
                }`}
                style={{ backgroundColor: t.color }}
              />
            ))}

            <label
              title="自定义颜色"
              className={`w-7 h-7 rounded-md cursor-pointer transition-all inline-flex items-center justify-center overflow-hidden ${
                themeKey === 'custom' ? 'ring-2 ring-offset-1 ring-gray-400' : 'hover:scale-110'
              }`}
              style={
                customHex
                  ? { backgroundColor: customHex }
                  : { background: 'conic-gradient(from 0deg, #ef4444, #eab308, #22c55e, #06b6d4, #3b82f6, #8b5cf6, #ef4444)' }
              }
            >
              <input
                type="color"
                value={customHex || '#4f46e5'}
                onChange={(e) => {
                  setCustomHex(e.target.value);
                  setThemeKey('custom');
                }}
                className="sr-only"
              />
            </label>
          </div>
        </div>

        {/* ── 界面明暗 ─────────────────────────────── */}
        <div className="mb-5">
          <div className="text-[12px] font-medium text-gray-700 mb-2">界面明暗</div>
          {/* 「自动」只作为单个仪表盘的可选项，全局这里只给浅色/深色 */}
          <div className="grid grid-cols-3 gap-2">
            {([
              { key: 'light', label: '浅色' },
              { key: 'dark', label: '深色' },
            ] as const).map((m) => {
              const active = appearance === m.key;
              return (
                <button
                  key={m.key}
                  onClick={() => setAppearance(m.key)}
                  className={`py-2.5 rounded-lg border text-[12px] transition-colors ${
                    active ? 'border-indigo-500 bg-indigo-50/60 text-indigo-700 font-medium' : 'border-gray-200 text-gray-600 hover:border-gray-300'
                  }`}
                >
                  {m.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* ── 效果预览（草稿值实时渲染） ───────────────── */}
        <div>
          <div className="text-[12px] font-medium text-gray-700 mb-2">效果预览</div>
          <div className="rounded-xl border border-gray-200 bg-gray-50/60 p-4 space-y-4">
            {/* 四个图标等分整行，鼠标移上去看动效 */}
            <div className="grid grid-cols-4 gap-3">
              {(['folder', 'settings', 'star', 'bell'] as const).map((n) => (
                <span
                  key={n}
                  data-kubai-trigger
                  className="h-14 rounded-lg bg-white border border-gray-200 flex items-center justify-center"
                >
                  <Icon
                    name={n}
                    size={Math.round(28 * draft.scale)}
                    variant={draft.variant}
                    strokeWidth={draft.strokeWidth}
                    trigger={draft.trigger}
                    color={iconColor(n)}
                  />
                </span>
              ))}
            </div>

            <div className="flex items-center gap-3">
              <span
                data-kubai-trigger
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-md text-[13px] font-medium flex-1"
                style={{ backgroundColor: previewSoft, color: previewMain }}
              >
                <Icon
                  name="zap"
                  size={16}
                  variant={draft.variant}
                  strokeWidth={draft.strokeWidth}
                  trigger={draft.trigger}
                  color={iconColor('zap')}
                />
                标签
              </span>
              <button
                data-kubai-trigger
                className="inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-lg text-white text-[13px] font-medium flex-1"
                style={{ backgroundColor: previewMain }}
              >
                <Icon name="plus" size={16} variant={draft.variant} strokeWidth={draft.strokeWidth} trigger={draft.trigger} color="#ffffff" />
                主按钮
              </button>
              <span data-kubai-trigger className="inline-flex items-center justify-center gap-1.5 text-[13px] font-medium flex-1" style={{ color: previewMain }}>
                <Icon
                  name="link-2"
                  size={16}
                  variant={draft.variant}
                  strokeWidth={draft.strokeWidth}
                  trigger={draft.trigger}
                  color={iconColor('link-2')}
                />
                文字链接
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* ── 底部操作 ─────────────────────────────── */}
      <div className="shrink-0 px-5 py-3 border-t border-gray-100 flex items-center justify-between">
        <button
          onClick={reset}
          className="text-[11px] px-2.5 py-1.5 rounded-md text-gray-500 hover:text-gray-700 hover:bg-gray-100"
        >
          恢复默认
        </button>
        <button
          onClick={confirm}
          className="text-xs px-5 py-2 rounded-lg text-white font-medium transition-colors"
          style={{ backgroundColor: previewMain }}
        >
          确定
        </button>
      </div>
    </div>
  );
}
