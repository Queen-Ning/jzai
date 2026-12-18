'use client';

/**
 * 平台图标库「载入图标」渲染器（值 `lib:<id>`）。
 *
 * 图标内容存在平台表里，与来源应用是否还在无关。
 * 如果该图标已被手动移除（库里查不到），回落到系统默认图标（LayoutGrid），绝不留空。
 *
 * 从应用纳入的图标遵循 Kubai 规范（名称、风格与官方图标一致）：
 * 优先按来源风格用 kubai-icons-react 的动态组件渲染，这样能跟随全局外观
 * （线稿 / 双色 / 实心 / 淡彩、描边、主题色、多彩、悬停动效）；
 * 若图标名不在 Kubai 官方集合中，则回退为表中的原始 SVG。
 */
import LayoutGrid from 'kubai-icons-react/line/icons/layout-grid';
import { DynamicIcon as LineDynamic } from 'kubai-icons-react/line/dynamic';
import { DynamicIcon as DuotoneDynamic } from 'kubai-icons-react/duotone/dynamic';
import { DynamicIcon as LayeredDynamic } from 'kubai-icons-react/dynamic';
import { useIconLibraryItem } from '@/lib/icon-library';
import { useIconSettings } from '@/components/ui/IconStyle';
import { hueClassForIcon, COLORFUL_BASE } from '@/lib/icon-color';
import type { IconVariant } from '@/lib/icon-registry';

export interface LibIconProps {
  id?: string;
  size?: number;
  color?: string;
  className?: string;
  title?: string;
  style?: React.CSSProperties;
  /** 动效触发源；不传则跟随全局图标设置 */
  trigger?: 'hover' | 'parent' | 'none';
  /** 风格；不传则跟随全局图标设置（仅线稿风格生效） */
  variant?: IconVariant;
  /** 描边粗细；不传则跟随全局图标设置（仅线稿风格生效） */
  strokeWidth?: number;
}

export function LibIcon({
  id,
  size = 16,
  color,
  className,
  title,
  style,
  trigger,
  variant,
  strokeWidth,
}: LibIconProps) {
  const item = useIconLibraryItem(id);
  const s = useIconSettings();

  if (!item) {
    // 已移除 / 尚未加载：系统默认图标，避免空位
    return (
      <LayoutGrid
        size={size}
        color={color}
        strokeWidth={1.4}
        trigger="none"
        className={className}
        title={title}
        style={style}
      />
    );
  }

  // 多彩模式：与内置图标一致，按图标名分配到 8 档色相（className 已有 jz-hue 时不重复叠加）
  const colorful = s.colorMode === 'colorful' && (!color || color === COLORFUL_BASE);
  const finalColor = color ?? (colorful ? COLORFUL_BASE : undefined);
  const hueCls = colorful && !/\bjz-hue-\d\b/.test(className || '')
    ? hueClassForIcon(item.name || id || '')
    : '';
  const mergedCls = [className, hueCls].filter(Boolean).join(' ') || undefined;

  // 原始 SVG 兜底：非 Kubai 命名 / 官方集合里查不到该图标时使用
  const rawSvg = (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={item.viewBox || '0 0 24 24'}
      width={size}
      height={size}
      fill="none"
      className={mergedCls}
      style={{ color: finalColor || 'currentColor', pointerEvents: 'none', ...style }}
      role={title ? 'img' : undefined}
      aria-label={title || undefined}
      dangerouslySetInnerHTML={{ __html: item.svg }}
    />
  );

  const name = item.name;
  const styleKey = (item.style || 'line').toLowerCase();
  const common = {
    name,
    size,
    color: finalColor,
    className: mergedCls,
    title,
    style,
    trigger: trigger ?? s.trigger,
    fallback: rawSvg,
  };

  if (styleKey === 'duotone') return <DuotoneDynamic {...common} />;
  if (styleKey === 'layered') return <LayeredDynamic {...common} />;
  // 线稿风格：按 Kubai 官方线稿渲染，跟随描边粗细 / 线稿变体 / 悬停动效
  return (
    <LineDynamic
      {...common}
      variant={variant ?? s.variant}
      strokeWidth={strokeWidth ?? s.strokeWidth}
    />
  );
}

export default LibIcon;
