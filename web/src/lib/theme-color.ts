/**
 * 主题色的存与取。
 *
 * 单独抽出来是因为它要在两处使用：
 * - 页面加载时（IconStyleProvider 里调 initThemeColor）—— 否则刷新后颜色丢失
 * - 外观面板里切换主题色
 *
 * 存储格式：`indigo` / `blue` / … 或 `custom:#4f46e5`
 */

export const THEME_KEY = 'jz_theme_color';

export const THEMES = [
  { key: 'indigo', label: '靛蓝', color: '#4f46e5', palette: { 50: '#eef2ff', 100: '#e0e7ff', 500: '#6366f1', 600: '#4f46e5', 700: '#4338ca' } },
  { key: 'blue', label: '深蓝', color: '#2563eb', palette: { 50: '#eff6ff', 100: '#dbeafe', 500: '#3b82f6', 600: '#2563eb', 700: '#1d4ed8' } },
  { key: 'cyan', label: '青蓝', color: '#0891b2', palette: { 50: '#ecfeff', 100: '#cffafe', 500: '#06b6d4', 600: '#0891b2', 700: '#0e7490' } },
  { key: 'teal', label: '蓝绿', color: '#0d9488', palette: { 50: '#f0fdfa', 100: '#ccfbf1', 500: '#14b8a6', 600: '#0d9488', 700: '#0f766e' } },
  { key: 'emerald', label: '翠绿', color: '#059669', palette: { 50: '#ecfdf5', 100: '#d1fae5', 500: '#10b981', 600: '#059669', 700: '#047857' } },
  { key: 'amber', label: '琥珀', color: '#d97706', palette: { 50: '#fffbeb', 100: '#fef3c7', 500: '#f59e0b', 600: '#d97706', 700: '#b45309' } },
  { key: 'orange', label: '橙', color: '#ea580c', palette: { 50: '#fff7ed', 100: '#ffedd5', 500: '#f97316', 600: '#ea580c', 700: '#c2410c' } },
  { key: 'rose', label: '玫红', color: '#e11d48', palette: { 50: '#fff1f2', 100: '#ffe4e6', 500: '#f43f5e', 600: '#e11d48', 700: '#be123c' } },
  { key: 'violet', label: '紫罗兰', color: '#7c3aed', palette: { 50: '#f5f3ff', 100: '#ede9fe', 500: '#8b5cf6', 600: '#7c3aed', 700: '#6d28d9' } },
  { key: 'slate', label: '石板', color: '#475569', palette: { 50: '#f8fafc', 100: '#f1f5f9', 500: '#64748b', 600: '#475569', 700: '#334155' } },
];

export type ThemePalette = Record<string, string>;

/** 从一个主色推出五档色阶：50/100 提亮，600/700 压暗，600 作为主色 */
export function paletteFromHex(hex: string): ThemePalette | null {
  const clean = hex.replace('#', '');
  if (!/^[0-9a-fA-F]{6}$/.test(clean)) return null;
  const r = parseInt(clean.slice(0, 2), 16);
  const g = parseInt(clean.slice(2, 4), 16);
  const b = parseInt(clean.slice(4, 6), 16);
  const toWhite = (v: number, k: number) => Math.round(v + (255 - v) * k);
  const toBlack = (v: number, k: number) => Math.round(v * (1 - k));
  const hex2 = (arr: number[]) =>
    '#' + arr.map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, '0')).join('');
  return {
    50: hex2([toWhite(r, 0.94), toWhite(g, 0.94), toWhite(b, 0.94)]),
    100: hex2([toWhite(r, 0.86), toWhite(g, 0.86), toWhite(b, 0.86)]),
    500: hex2([Math.round(r * 1.06), Math.round(g * 1.06), Math.round(b * 1.06)]),
    600: '#' + clean,
    700: hex2([toBlack(r, 0.18), toBlack(g, 0.18), toBlack(b, 0.18)]),
  };
}

function writePalette(palette: ThemePalette) {
  if (typeof document === 'undefined') return;
  const root = document.documentElement;
  for (const [shade, value] of Object.entries(palette)) {
    root.style.setProperty(`--jz-color-indigo-${shade}`, value);
  }
}

/** 把某个主题写进 CSS 变量（不改 localStorage） */
export function applyPalette(palette: ThemePalette) {
  writePalette(palette);
}

/** 取出某个存储值对应的调色板 */
export function paletteOf(key: string): ThemePalette | null {
  if (key.startsWith('custom:')) return paletteFromHex(key.slice(7));
  return THEMES.find((t) => t.key === key)?.palette ?? null;
}

/** 应用并持久化 */
export function commitTheme(stored: string) {
  const palette = paletteOf(stored);
  if (!palette) return;
  writePalette(palette);
  try {
    localStorage.setItem(THEME_KEY, stored);
  } catch {}
}

/** 页面加载时调用：把上次保存的主题色重新应用上 */
export function initThemeColor() {
  if (typeof window === 'undefined') return;
  let saved = '';
  try {
    saved = localStorage.getItem(THEME_KEY) || '';
  } catch {}
  if (!saved) return;
  const palette = paletteOf(saved);
  if (palette) writePalette(palette);
}
