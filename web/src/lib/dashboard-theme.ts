/**
 * 仪表盘的明暗主题解析。
 *
 * 三个值：
 * - light / dark：仪表盘自己定的风格
 * - system：跟随「外观 → 界面明暗」的设置；那项本身也可以再跟随操作系统
 *
 * 新建仪表盘时可选「跟随系统」，之后在「外观」里改明暗，这类仪表盘会一起变。
 */

export type DashTheme = 'light' | 'dark' | 'system';
export type AppearanceTheme = 'light' | 'dark' | 'system';

const APPEARANCE_KEY = 'jz_appearance_theme';

export function getAppearanceTheme(): AppearanceTheme {
  if (typeof window === 'undefined') return 'light';
  try {
    const v = localStorage.getItem(APPEARANCE_KEY);
    if (v === 'dark' || v === 'system') return v;
    return 'light';
  } catch {
    return 'light';
  }
}

export function setAppearanceTheme(v: AppearanceTheme) {
  try {
    localStorage.setItem(APPEARANCE_KEY, v);
  } catch {}
  // 让全站知道自己该用哪种明暗（页面根节点挂 data-jz-appearance）
  if (typeof document !== 'undefined') {
    document.documentElement.dataset.jzAppearance = v;
  }
}

function osPrefersDark(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
}

/** 把任意 theme 值解析成实际渲染用的 light / dark */
export function resolveDashTheme(theme?: string | null): 'light' | 'dark' {
  const own: DashTheme = theme === 'dark' ? 'dark' : theme === 'system' ? 'system' : 'light';

  if (own === 'dark') return 'dark';
  if (own === 'light') return 'light';

  // 跟随系统 → 看外观设置
  const appearance = getAppearanceTheme();
  if (appearance === 'dark') return 'dark';
  if (appearance === 'light') return 'light';
  return osPrefersDark() ? 'dark' : 'light';
}
