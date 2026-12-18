'use client';

/**
 * 图标颜色辅助：全站「多彩」模式按图标名固定分配到 8 个色相档，
 * 具体色相由 globals.css 的 .jz-hue-N 做 hue-rotate，跟随主题色。
 */
export function hueClassForIcon(key: string): string {
  let h = 0;
  for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) % 9973;
  return `jz-hue-${h % 8}`;
}

/** 多彩模式的基准色：跟随主题色 */
export const COLORFUL_BASE = 'var(--jz-color-indigo-600, #4f46e5)';

/** 兼容旧调用：预览场景需要一个具体的颜色 */
export function colorForIcon(key: string): string {
  const idx = Number(hueClassForIcon(key).replace('jz-hue-', ''));
  return `hsl(${idx * 45} 70% 55%)`;
}
