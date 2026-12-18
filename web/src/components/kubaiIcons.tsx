'use client';

/**
 * Kubai Icons 接入层。
 *
 * 侧栏导航图标由后端下发字符串（`img:/icons/xxx.svg` 或 `⚙` 这类字符），
 * 这里按「图标路径 → Kubai 线稿组件」建映射，渲染时优先用 Kubai 组件，
 * 映射不到的仍回落到原来的 img / 字符渲染。
 *
 * 统一 strokeWidth=1.4（库默认 2），线细一档，28px 下更精致。
 * 「AI员工」库里没有贴切的：齿轮/工牌语义都偏，这里自绘「人形 + AI」。
 */
import type { ComponentType } from 'react';
import MessagesSquare from 'kubai-icons-react/line/icons/messages-square';
import ChartLine from 'kubai-icons-react/line/icons/chart-line';
import ChartArea from 'kubai-icons-react/line/icons/chart-area';
import Link2 from 'kubai-icons-react/line/icons/link-2';
import Bot from 'kubai-icons-react/line/icons/bot';
import LayoutGrid from 'kubai-icons-react/line/icons/layout-grid';
import Library from 'kubai-icons-react/line/icons/library';
import Settings from 'kubai-icons-react/line/icons/settings';
import ShoppingBag from 'kubai-icons-react/line/icons/shopping-bag';
import Package from 'kubai-icons-react/line/icons/package';
import TrendingUp from 'kubai-icons-react/line/icons/trending-up';
import UserRound from 'kubai-icons-react/line/icons/user-round';
import ClipboardList from 'kubai-icons-react/line/icons/clipboard-list';
import { useIconSettings } from '@/components/ui/IconStyle';
import { BY_NAME } from '@/lib/icon-registry';
import { LibIcon } from '@/components/LibIcon';
import { hueClassForIcon, COLORFUL_BASE } from '@/components/ui/Icon';
import type { IconVariant } from '@/lib/icon-registry';

type KubaiComponent = ComponentType<{
  size?: number;
  color?: string;
  strokeWidth?: number;
  variant?: IconVariant;
  trigger?: 'hover' | 'parent' | 'none';
  className?: string;
  title?: string;
  style?: React.CSSProperties;
}>;

type KubaiProps = {
  size?: number;
  color?: string;
  strokeWidth?: number;
  variant?: IconVariant;
  trigger?: 'hover' | 'parent' | 'none';
  className?: string;
  title?: string;
  /** 少数场景需要直接控制（如 pointerEvents），补进来避免类型报错 */
  style?: React.CSSProperties;
};


/**
 * 自绘图标也要跟随「外观 → 图标风格」。
 *
 * 淡彩（solid-tint）必须用 currentColor + 不透明：Kubai 原生的淡彩是实心填充，
 * 颜色取父级文字色。以前这里写成 color + 0.3 透明度，颜色是固定的 #8a8a8a，
 * 深色下比原生图标暗一大截，技能和 AI员工两个图标看起来像另一套风格。
 */
function paintOf(variant: IconVariant | undefined, color: string) {
  switch (variant) {
    case 'fill':
      return { fill: color, fillOpacity: 1, stroke: color };
    case 'solid-tint':
      // Kubai 的淡彩是「固定近白填充 + 深描边」，浅色深色都一样，不是跟随前景色。
      // 之前跟随 currentColor 会让填充和描边同色，轮廓糊掉；跟 --jz-fg 又会在浅色下变纯黑。
      return { fill: '#e8e8e8', fillOpacity: 1, stroke: color };
    case 'line-duo':
      return { fill: color, fillOpacity: 0.16, stroke: color };
    default:
      return { fill: 'none', fillOpacity: 0, stroke: color };
  }
}

/**
 * 「AI员工」自绘图标：人形轮廓 + 右下 AI 字母。
 * 库里没有贴切语义（id-badge 是工牌、user-cog 是齿轮、users 是团队），
 * 这里按 Kubai 的 24 网格与线稿规范自绘，hover 时 AI 轻微弹出。
 */
export function JzCoworker({ size = 28, color = 'currentColor', strokeWidth = 1.4, variant, className, title }: KubaiProps) {
  const paint = paintOf(variant, color);
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fillOpacity={paint.fillOpacity}
      strokeWidth={strokeWidth}
      style={{ fill: paint.fill, stroke: paint.stroke }}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      {/* 头：完整圆 */}
      <path className="jz-cw-head" d="M7.65 7.4A3.85 3.85 0 1 1 15.35 7.4A3.85 3.85 0 1 1 7.65 7.4Z" />
      {/* 肩：左侧竖边收口，圆弧起肩，向右开口为 AI 让位 */}
      <path d="M4.6 20V19C4.6 16.5 6.6 14.6 9.1 14.6H12.4" />
      {/* AI 字母组：三个子路径合成一条，与 Kubai 数据模块保持一致 */}
      <g className="jz-cw-ai" fill="none" fillOpacity={0}>
        <path d="M13.8 20L16.4 13.4L19 20M14.8 17.8H18M20.6 13.4V20" />
      </g>
    </svg>
  );
}

/**
 * 「技能」自绘图标：与官方 zap 同一条路径，但换掉自带的透明度闪烁动效
 * （官方 fx 用 a:[.15,1,.15,1] 让线条连闪两下，观感廉价）。
 * 这里改为起跳挤压的弹跳，动作在 CSS 里（jz-zap-jump）。
 */
function ZapGlyph({ size = 28, color = 'currentColor', strokeWidth = 1.4, variant, className, title }: KubaiProps) {
  const paint = paintOf(variant, color);
  return (
    <svg
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fillOpacity={paint.fillOpacity}
      strokeWidth={strokeWidth}
      style={{ fill: paint.fill, stroke: paint.stroke }}
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      role={title ? 'img' : undefined}
      aria-hidden={title ? undefined : true}
      aria-label={title}
    >
      <path
        className="jz-zap-bolt"
        d="M13.25 6.905C13.452 4.405 13.528 3.469 12.832 3.2C12.135 2.931 11.562 3.675 10.031 5.66L5.836 11.101C4.913 12.298 4.462 12.882 4.736 13.441C5.011 14 5.75 14 7.261 14L11 14L10.75 17.095C10.548 19.595 10.472 20.531 11.168 20.8C11.865 21.069 12.438 20.325 13.969 18.34L18.164 12.899C19.087 11.702 19.538 11.118 19.264 10.559C18.989 10 18.25 10 16.739 10L13 10Z"
      />
    </svg>
  );
}

/** 原有图标路径 → Kubai 线稿图标 */
const BY_PATH: Record<string, KubaiComponent> = {
  '/icons/chat.svg': MessagesSquare,
  '/icons/dashboard.svg': ChartArea,
  '/icons/connectors.svg': Link2,
  '/icons/skills.svg': ZapGlyph,
  '/icons/agents.svg': Bot,
  '/icons/coworker.svg': JzCoworker,
  '/icons/apps.svg': LayoutGrid,
  '/icons/knowledge.svg': Library,
  '/icons/cfg.svg': Settings,
};

/** 没有图片路径、以字符表示的内置图标：把常见 emoji 映射成线稿图标，保证侧栏风格统一 */
const BY_CHAR: Record<string, KubaiComponent> = {
  '⚙': Settings,
  '⚙️': Settings,
  '🛍': ShoppingBag,
  '🛍️': ShoppingBag,
  '📦': Package,
  '📈': TrendingUp,
  '📊': TrendingUp,
  '🔗': Link2,
  '⚡': ZapGlyph,
  '⚡️': ZapGlyph,
  '🤖': Bot,
  '👤': UserRound,
  '👥': UserRound,
  '⊞': LayoutGrid,
  '📋': ClipboardList,
  '📚': Library,
  '💬': MessagesSquare,
  '🔧': Settings,
  '🧩': LayoutGrid,
};

/** `lib:<id>` 平台图标库载入图标的稳定代理组件（同一值复用，避免每次渲染重建） */
const LIB_PROXIES = new Map<string, KubaiComponent>();
function libProxyFor(icon: string): KubaiComponent {
  const cached = LIB_PROXIES.get(icon);
  if (cached) return cached;
  const id = icon.slice(4);
  const Proxy = (props: any) => <LibIcon id={id} {...props} />;
  Proxy.displayName = 'LibIconProxy';
  LIB_PROXIES.set(icon, Proxy as KubaiComponent);
  return Proxy as KubaiComponent;
}

/** 取图标对应的 Kubai 组件；没有匹配返回 null。 */
export function kubaiIconFor(icon?: string | null): KubaiComponent | null {
  if (!icon) return null;
  // lib:图标库ID —— 从平台图标库载入的图标（应用卸载后仍在，被移除时回落系统默认）
  if (icon.startsWith('lib:')) return libProxyFor(icon);
  // kubai:图标名 —— 直接指向注册表里的线稿图标，供「更换图标」使用
  if (icon.startsWith('kubai:')) return (BY_NAME[icon.slice(6)] as KubaiComponent | undefined) ?? null;
  if (icon.startsWith('img:')) return BY_PATH[icon.slice(4)] ?? null;
  return BY_CHAR[icon] ?? null;
}

export interface KubaiPanelIconProps {
  /** 后端下发的原始 icon 字符串 */
  icon?: string | null;
  size?: number;
  color?: string;
  /**
   * 是否开启库自带的 hover 动效（默认开启）。
   * 开启时用 trigger="parent"，热区是最近的 `[data-kubai-trigger]` 元素
   * （通常是整个按钮，含底色与文字），指针在按钮内移动不会反复触发。
   */
  motion?: boolean;
  className?: string;
}

/** 侧栏 / 页签通用的 Kubai 图标渲染；没有映射时返回 null，调用方自行回退。 */
export function KubaiPanelIcon({ icon, size = 28, color, motion = true, className }: KubaiPanelIconProps) {
  // 跟随全局图标设置（风格/粗细/尺寸），否则侧栏不响应「设置 → 外观」
  const settings = useIconSettings();
  const Glyph = kubaiIconFor(icon);
  if (!Glyph) return null;
  // 多彩模式下，调用方没指定具体颜色（null / currentColor）时给图标一个专属色
  const wantColorful = settings.colorMode === 'colorful' && (color === undefined || color === 'currentColor');
  const finalColor = wantColorful ? COLORFUL_BASE : color;
  const mergedCls = [className, wantColorful ? hueClassForIcon(icon ?? '') : ''].filter(Boolean).join(' ') || undefined;
  return (
    <Glyph
      size={Math.max(8, Math.round(size * (settings.scale || 1)))}
      color={finalColor}
      strokeWidth={settings.strokeWidth}
      variant={settings.variant}
      trigger={motion ? settings.trigger : 'none'}
      className={mergedCls}
      style={{ pointerEvents: 'none' }}
    />
  );
}
