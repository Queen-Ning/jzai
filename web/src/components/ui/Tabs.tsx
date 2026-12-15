'use client';

/**
 * 统一页签组件
 *
 * 背景：项目里「下划线式 tab」在 6 个文件里各写一遍，「药丸式」在 22 个文件里各写一遍，
 * padding 从 px-4 到 px-5、选中态从 indigo-500 到 indigo-600 都有，所以同一类控件
 * 在不同页面看起来不一样。这里收敛成一份实现。
 *
 * 颜色走语义类（border-primary / text-primary / text-muted-foreground），
 * 因此换品牌色时会跟随统一外观配置中心一起变，不需要回来改组件。
 */

import type { ReactNode } from 'react';

export interface TabItem {
  key: string;
  label: ReactNode;
  /** 右侧计数或状态点，传 null 不占位 */
  badge?: ReactNode;
  disabled?: boolean;
}

export interface TabsProps {
  items: TabItem[];
  value: string;
  onChange: (key: string) => void;
  /**
   * underline：页面级导航、二级导航（默认）
   * pill：筛选器、视图切换等轻量场景
   */
  variant?: 'underline' | 'pill';
  /** sm 用于面板内二级导航，md 用于页面级 */
  size?: 'sm' | 'md';
  /** 等分父容器宽度 */
  grow?: boolean;
  className?: string;
}

const SIZES = {
  underline: {
    sm: 'px-4 py-2 text-xs',
    md: 'px-4 py-2.5 text-[13px]',
  },
  pill: {
    sm: 'px-2.5 py-1 text-xs',
    md: 'px-3 py-1.5 text-[13px]',
  },
} as const;

export function Tabs({
  items,
  value,
  onChange,
  variant = 'underline',
  size = 'sm',
  grow = false,
  className = '',
}: TabsProps) {
  if (variant === 'pill') {
    return (
      <div className={`inline-flex items-center gap-1 ${className}`} role="tablist">
        {items.map((it) => {
          const active = it.key === value;
          return (
            <button
              key={it.key}
              role="tab"
              aria-selected={active}
              disabled={it.disabled}
              onClick={() => onChange(it.key)}
              className={[
                SIZES.pill[size],
                'rounded-md font-medium transition-colors whitespace-nowrap',
                grow ? 'flex-1' : '',
                active
                  ? 'bg-primary/10 text-primary'
                  : 'text-muted-foreground hover:text-foreground hover:bg-secondary',
                it.disabled ? 'opacity-40 cursor-not-allowed' : '',
              ].filter(Boolean).join(' ')}
            >
              {it.label}
              {it.badge != null && <span className="ml-1.5">{it.badge}</span>}
            </button>
          );
        })}
      </div>
    );
  }

  return (
    <div
      className={`flex items-center border-b border-border ${className}`}
      role="tablist"
    >
      {items.map((it) => {
        const active = it.key === value;
        return (
          <button
            key={it.key}
            role="tab"
            aria-selected={active}
            disabled={it.disabled}
            onClick={() => onChange(it.key)}
            className={[
              SIZES.underline[size],
              'font-medium border-b-2 -mb-px transition-colors whitespace-nowrap',
              grow ? 'flex-1' : '',
              active
                ? 'border-primary text-primary'
                : 'border-transparent text-muted-foreground hover:text-foreground',
              it.disabled ? 'opacity-40 cursor-not-allowed' : '',
            ].filter(Boolean).join(' ')}
          >
            {it.label}
            {it.badge != null && <span className="ml-1.5">{it.badge}</span>}
          </button>
        );
      })}
    </div>
  );
}

/**
 * 计数徽标：配合 Tabs 的 badge 用，统一「3」这种小圆点数字的样式。
 * 单独导出是为了统计类页签不必各自写一遍 span。
 */
export function TabCount({ children }: { children: ReactNode }) {
  return (
    <span className="inline-flex items-center justify-center min-w-[16px] h-[16px] px-1 rounded-full bg-secondary text-muted-foreground text-[10px] leading-none">
      {children}
    </span>
  );
}
