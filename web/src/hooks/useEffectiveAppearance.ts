import { useEffect, useState } from 'react';

/**
 * 当前实际生效的明暗。
 *
 * 优先读 html[data-jz-appearance]（用户在外观里的选择），属性缺失时回退到系统偏好。
 * 两个来源的变化都会触发更新：
 * - 用户在外观面板切换 → 属性变化 → MutationObserver
 * - 设置为「跟随系统」时系统换配色 → IconStyleProvider 重写属性，同时这里也监听 matchMedia 兜底
 *
 * 用于 Monaco、Univer 这类自带主题系统、不读 CSS 变量的第三方组件。
 */
export function useEffectiveAppearance(): 'light' | 'dark' {
  const [mode, setMode] = useState<'light' | 'dark'>('light');

  useEffect(() => {
    const read = () => {
      const attr = document.documentElement.dataset.jzAppearance;
      if (attr === 'dark' || attr === 'light') {
        setMode(attr);
        return;
      }
      setMode(window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
    };

    read();

    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-jz-appearance'],
    });

    const mq = window.matchMedia?.('(prefers-color-scheme: dark)');
    mq?.addEventListener?.('change', read);

    return () => {
      observer.disconnect();
      mq?.removeEventListener?.('change', read);
    };
  }, []);

  return mode;
}
