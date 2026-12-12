'use client';

/**
 * 全站图标设置
 *
 * 一个入口控制四件事：风格、粗细、动效、尺寸比例。
 * 设置存在 localStorage，改动后通过自定义事件广播给所有 <Icon>，
 * 不需要刷新页面，也不需要重新构建。
 *
 * 优先级：单个 <Icon> 上传的 prop > 全局设置 > 默认值。
 */
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import type { IconVariant } from '@/lib/icon-registry';
import { initThemeColor } from '@/lib/theme-color';
import { getAppearanceTheme } from '@/lib/dashboard-theme';

export interface IconSettings {
  /** 线稿 / 双色 / 实心 / 实心淡彩 */
  variant: IconVariant;
  /** 描边粗细（只对线稿类生效） */
  strokeWidth: number;
  /** 动效触发：none 关闭 / hover 自身 / parent 跟随父容器 */
  trigger: 'hover' | 'parent' | 'none';
  /** 整体尺寸比例，1 = 各组件自带的尺寸 */
  scale: number;
  /** 图标颜色：inherit 跟随文字色；colorful 每个图标一个专属色 */
  colorMode: 'inherit' | 'colorful';
}

export const DEFAULT_ICON_SETTINGS: IconSettings = {
  variant: 'outline',
  strokeWidth: 1.4,
  trigger: 'none',
  scale: 1,
  colorMode: 'inherit',
};

const STORAGE_KEY = 'jz_icon_settings';
const CHANGE_EVENT = 'jz-icon-settings-change';

export function loadIconSettings(): IconSettings {
  if (typeof window === 'undefined') return DEFAULT_ICON_SETTINGS;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_ICON_SETTINGS;
    return { ...DEFAULT_ICON_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_ICON_SETTINGS;
  }
}

export function saveIconSettings(patch: Partial<IconSettings>) {
  if (typeof window === 'undefined') return;
  const next = { ...loadIconSettings(), ...patch };
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
  } catch {}
  applyIconTrigger(next.trigger);
  window.dispatchEvent(new CustomEvent<IconSettings>(CHANGE_EVENT, { detail: next }));
}

/** 把动效开关写到 html 上，供自绘图标的 CSS 动画判断该不该播 */
function applyIconTrigger(trigger: IconSettings['trigger']) {
  if (typeof document === 'undefined') return;
  document.documentElement.dataset.iconTrigger = trigger;
}

const IconSettingsContext = createContext<IconSettings>(DEFAULT_ICON_SETTINGS);

export function IconStyleProvider({
  initial,
  children,
}: {
  initial?: Partial<IconSettings>;
  children: ReactNode;
}) {
  const [settings, setSettings] = useState<IconSettings>({
    ...DEFAULT_ICON_SETTINGS,
    ...initial,
  });

  useEffect(() => {
    // 首帧用默认值渲染（避免 SSR 与本地存储不一致的水合告警），挂载后立刻同步
    const loaded = loadIconSettings();
    setSettings(loaded);
    applyIconTrigger(loaded.trigger);
    // 刷新后把上次保存的主题色重新贴上，否则会回到默认靛蓝
    initThemeColor();
    // 界面明暗：恢复上次选择；选「跟随系统」时监听系统配色变化
    const mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
    const applyAppearance = () => {
      const v = getAppearanceTheme();
      const resolved = v === 'system' ? (mq && mq.matches ? 'dark' : 'light') : v;
      document.documentElement.dataset.jzAppearance = resolved;
    };
    applyAppearance();
    const onScheme = () => { if (getAppearanceTheme() === 'system') applyAppearance(); };
    if (mq) {
      if (mq.addEventListener) mq.addEventListener('change', onScheme);
      else if (mq.addListener) mq.addListener(onScheme);
    }
    const onChange = (e: Event) => {
      const detail = (e as CustomEvent<IconSettings>).detail;
      if (detail) setSettings(detail);
    };
    window.addEventListener(CHANGE_EVENT, onChange);
    return () => {
      window.removeEventListener(CHANGE_EVENT, onChange);
      if (mq) {
        if (mq.removeEventListener) mq.removeEventListener('change', onScheme);
        else if (mq.removeListener) mq.removeListener(onScheme);
      }
    };
  }, []);

  return <IconSettingsContext.Provider value={settings}>{children}</IconSettingsContext.Provider>;
}

export function useIconSettings(): IconSettings {
  return useContext(IconSettingsContext);
}

