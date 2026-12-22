'use client';

/**
 * Kubai 图标的运行时按名加载器（替代 kubai-icons 官方的 dynamic 装载器）。
 *
 * 官方装载器（kubai-icons 各风格的 dynamic.js）把全量图标写成静态 import() 映射，
 * Turbopack 会为 5345 个图标各生成一个 chunk，构建耗时从约 1 分钟涨到 8 分钟、内存峰值数十 GB。
 * 这里改为浏览器原生 ESM 按 URL 加载 public/kubai-icons 下的 CDN 产物（由 scripts/copy-kubai-icons.mjs 生成），
 * 打包器完全感知不到这些模块（webpackIgnore / turbopackIgnore），构建图只含实际静态引用的图标。
 *
 * 返回的默认导出与官方装载器一致：icon 定义对象，可直接传给 kubai-icons-react 的 DynamicIcon。
 */

export type KubaiStyle = 'line' | 'duotone' | 'layered';

// cdn 目录名：layered（默认风格）放在 icons/ 下
const STYLE_DIR: Record<KubaiStyle, string> = { line: 'line', duotone: 'duotone', layered: 'icons' };

export function makeLoadIcon(style: KubaiStyle): (name: string) => Promise<unknown> {
  const dir = STYLE_DIR[style];
  const cache = new Map<string, Promise<unknown>>();
  return (name: string) => {
    let p = cache.get(name);
    if (!p) {
      const url = `/kubai-icons/${dir}/icons/${encodeURIComponent(name)}.js`;
      p = import(/* webpackIgnore: true */ /* turbopackIgnore: true */ url).then(
        (m: { default?: unknown }) => m.default,
      );
      cache.set(name, p);
      // 加载失败（未知图标名）时清除缓存，允许改名后重试；DynamicIcon 自身会把失败渲染为 fallback
      p.catch(() => cache.delete(name));
    }
    return p;
  };
}
