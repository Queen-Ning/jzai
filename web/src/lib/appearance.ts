/**
 * 统一外观配置中心 —— 配置契约与变量生成
 *
 * 设计要点：
 * 1. 唯一的「可配置入口」是 CSS 变量 `--jz-*`，而不是 TS 里的样式对象。
 *    TS 这层只负责把一份配置翻译成变量声明，具体渲染交给 CSS。
 * 2. 未配置的项一律不输出，回落到 tokens.css 的默认值（= Tailwind 原色），
 *    因此「不传 config」与「接入前」视觉完全一致。
 * 3. 变量可挂在 :root（全局）或 [data-appearance="xxx"]（局部作用域），
 *    支持多租户/多主题共存。
 *
 * 变量命名约定：
 *   --jz-color-<色名>      例：--jz-color-gray-400、--jz-color-brand-600
 *   --jz-text-<刻度>       例：--jz-text-xs、--jz-text-2xs
 *   --jz-text-<刻度>--line-height
 *   --jz-font-<sans|mono>
 *   --jz-font-weight-<normal|medium|semibold|bold>
 *   --jz-radius-<sm|md|lg>
 *   --jz-hsl-<语义名>      例：--jz-hsl-primary（shadcn 语义色，HSL 分量）
 */

/** 字号刻度：前两个是项目里原有的硬编码补位（10px / 9px），其余对齐 Tailwind */
export type FontSizeScale =
  | '3xs' | '2xs' | 'xs-plus' | 'xs' | 'sm' | 'base' | 'lg' | 'xl' | '2xl' | '3xl' | '4xl';

export interface AppearanceConfig {
  /**
   * 颜色。键用令牌名，不带 `--jz-color-` 前缀。
   * 常见键：gray-50…gray-900、indigo-50…indigo-700、brand-50/100/500/600/700。
   * 也支持任意 Tailwind 色名（如 slate-200、emerald-500），只要模板里用过。
   */
  colors?: Record<string, string>;

  /** 字号。值需带单位，如 '13px'、'0.8125rem' */
  fontSize?: Partial<Record<FontSizeScale, string>>;

  /** 字号对应的行高，不传则沿用 tokens.css 默认 */
  lineHeight?: Partial<Record<FontSizeScale, string>>;

  /** 字族 */
  fontFamily?: {
    sans?: string;
    mono?: string;
  };

  /** 字重，数字或关键字 */
  fontWeight?: Partial<Record<'normal' | 'medium' | 'semibold' | 'bold', string | number>>;

  /** 圆角 */
  radius?: Partial<Record<'sm' | 'md' | 'lg', string>>;

  /**
   * shadcn 语义色（HSL 分量，不带 hsl()）。
   * 例：{ primary: '221 83% 53%', border: '214 32% 91%' }
   * 仅当使用 bg-primary / text-muted-foreground 这类语义类时才需要。
   */
  semantic?: Record<string, string>;
}

/** 把配置翻译成 CSS 变量声明表；未配置的项不出现 */
export function toCssVars(config: AppearanceConfig): Record<string, string> {
  const vars: Record<string, string> = {};

  for (const [k, v] of Object.entries(config.colors ?? {})) {
    if (v) vars[`--jz-color-${k}`] = v;
  }

  for (const [k, v] of Object.entries(config.fontSize ?? {})) {
    if (v) vars[`--jz-text-${k}`] = v;
  }

  for (const [k, v] of Object.entries(config.lineHeight ?? {})) {
    if (v) vars[`--jz-text-${k}--line-height`] = v;
  }

  if (config.fontFamily?.sans) vars['--jz-font-sans'] = config.fontFamily.sans;
  if (config.fontFamily?.mono) vars['--jz-font-mono'] = config.fontFamily.mono;

  for (const [k, v] of Object.entries(config.fontWeight ?? {})) {
    if (v != null) vars[`--jz-font-weight-${k}`] = String(v);
  }

  for (const [k, v] of Object.entries(config.radius ?? {})) {
    if (v) vars[`--jz-radius-${k}`] = v;
  }

  for (const [k, v] of Object.entries(config.semantic ?? {})) {
    if (v) vars[`--jz-hsl-${k}`] = v;
  }

  return vars;
}

/** 变量表 → 可直接塞进 style 属性的字符串 */
export function varsToStyleString(vars: Record<string, string>): string {
  return Object.entries(vars)
    .map(([k, v]) => `${k}:${v}`)
    .join(';');
}

/**
 * 品牌色一键替换：把 indigo 系整体换成另一组色。
 * 用于「换品牌色」这种最常见的场景，避免逐个传 7 个色阶。
 *
 * @example
 *   withBrandColor({}, { 50:'#eef2ff', 500:'#6366f1', 600:'#4f46e5', 700:'#4338ca' })
 */
export function withBrandColor(
  config: AppearanceConfig,
  palette: Partial<Record<50 | 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900, string>>,
): AppearanceConfig {
  const colors = { ...(config.colors ?? {}) };
  for (const [shade, hex] of Object.entries(palette)) {
    if (hex) colors[`indigo-${shade}`] = hex;
  }
  return { ...config, colors };
}

/** 默认配置为空 —— 所有值由 tokens.css 提供，保证与接入前完全一致 */
export const DEFAULT_APPEARANCE: AppearanceConfig = {};
