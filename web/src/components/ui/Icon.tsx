'use client';

/**
 * 统一图标组件
 *
 * 全站所有图标都走这里，好处是：
 *   1. 线稿 / 彩色由一个 variant 控制（默认跟随 IconStyleProvider）
 *   2. emoji 和字符图标可以原样传进来（graceful 兼容历史代码）
 *   3. 尺寸、描边、颜色只有一处默认值，不会再出现 16/18/20 混用
 *
 * @example
 *   <Icon name="x" />              // 语义化写法（推荐）
 *   <Icon glyph="✕" />             // 迁移期写法：保留原符号
 *   <Icon name="trash" variant="line-duo" />   // 单独要彩色
 */

import { resolveGlyph, type IconVariant } from '@/lib/icon-registry';
import { useIconSettings } from './IconStyle';
import { LibIcon } from '@/components/LibIcon';

export interface IconProps {
  /** Kubai 图标名，如 x / trash / chart-line */
  name?: string;
  /** 原 emoji 或字符，如 ✕ / 🗑 / ⟳ */
  glyph?: string;
  size?: number;
  color?: string;
  /** 不传则跟随全局图标风格 */
  variant?: IconVariant;
  strokeWidth?: number;
  className?: string;
  /** hover 动效触发源；默认不播放，避免列表里到处都在动 */
  trigger?: 'hover' | 'parent' | 'none';
  title?: string;
}

import { hueClassForIcon, COLORFUL_BASE, colorForIcon } from '@/lib/icon-color';

export { hueClassForIcon, COLORFUL_BASE, colorForIcon };

export function Icon({
  name,
  glyph,
  size = 16,
  color,
  variant,
  strokeWidth,
  className,
  trigger,
  title,
}: IconProps) {
  // 三处默认值都来自全局图标设置，单传 prop 时以 prop 为准
  const s = useIconSettings();

  // 平台图标库载入图标：值 lib:<id>，由平台表渲染；被移除/缺失时回落系统默认图标
  if (name && name.startsWith('lib:')) {
    const colorfulLib = s.colorMode === 'colorful' && !color;
    return (
      <LibIcon
        id={name.slice(4)}
        size={Math.max(8, Math.round(size * (s.scale || 1)))}
        color={color ?? (colorfulLib ? COLORFUL_BASE : undefined)}
        variant={variant ?? s.variant}
        strokeWidth={strokeWidth ?? s.strokeWidth}
        trigger={trigger ?? s.trigger}
        className={className}
        title={title}
      />
    );
  }

  const Cmp = resolveGlyph(name, glyph);

  // 映射不到就什么都不渲染，调用方自己决定要不要兜底文案
  if (!Cmp) return null;

  // 显式传入的 color 优先级最高；多彩模式下用主题色 + 固定色相偏移
  const colorful = s.colorMode === 'colorful' && !color;
  const finalColor = color ?? (colorful ? COLORFUL_BASE : undefined);
  const hueCls = colorful ? hueClassForIcon(name ?? glyph ?? '') : '';
  const mergedCls = [className, hueCls].filter(Boolean).join(' ') || undefined;

  return (
    <Cmp
      size={Math.max(8, Math.round(size * (s.scale || 1)))}
      color={finalColor}
      variant={variant ?? s.variant}
      strokeWidth={strokeWidth ?? s.strokeWidth}
      className={mergedCls}
      trigger={trigger ?? s.trigger}
      title={title}
    />
  );
}

