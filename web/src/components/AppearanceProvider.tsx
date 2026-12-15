import { toCssVars, varsToStyleString, type AppearanceConfig } from '@/lib/appearance';

/**
 * 外观配置注入组件（服务端组件，零客户端 JS）
 *
 * 用法：
 *   // 1. 全局默认（挂在 layout 的 body 里，不传 config 时什么都不输出）
 *   <AppearanceProvider />
 *
 *   // 2. 传入配置（未来从后端/租户配置读取）
 *   <AppearanceProvider config={{ colors: { 'gray-400': '#94a3b8' } }} />
 *
 *   // 3. 局部作用域：只影响带 data-appearance="dark-x" 的子树
 *   <AppearanceProvider scope="dark-x" config={{...}} />
 *   <div data-appearance="dark-x">...</div>
 *
 * 为什么用 <style> 而不是给 html 加 style：
 * - 服务端渲染即可生效，不闪
 * - 不需要 'use client'，不增加客户端包体积
 * - 局部作用域时可以用属性选择器，比逐节点传 style 干净
 */
export interface AppearanceProviderProps {
  config?: AppearanceConfig;
  /** 不传 = 全局 :root；传了就只作用于 [data-appearance="scope"] 子树 */
  scope?: string;
  /** 便于调试与多处共存时区分，默认按 scope 生成 */
  id?: string;
}

export function AppearanceProvider({ config, scope, id }: AppearanceProviderProps) {
  const vars = toCssVars(config ?? {});
  const body = varsToStyleString(vars);

  // 没有配置就不输出任何东西，默认值由 tokens.css 负责
  if (!body) return null;

  const selector = scope ? `[data-appearance="${scope}"]` : ':root';
  const styleId = id ?? (scope ? `jz-appearance-${scope}` : 'jz-appearance');

  return (
    <style
      id={styleId}
      data-jz-appearance=""
      dangerouslySetInnerHTML={{ __html: `${selector}{${body}}` }}
    />
  );
}
