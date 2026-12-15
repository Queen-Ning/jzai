/**
 * Temporal 平台组件配置（企业套件 MC13）。
 *
 * 来源：system.json 的 `temporal: { enabled, address }`；环境变量 TEMPORAL_ENABLED、TEMPORAL_ADDRESS
 * 非空时覆盖对应项。Docker 编排把这两个变量缺省传成空串，空串视为未设置，仍以 system.json 为准。
 * 主台进程只读配置、做 TCP 探测，不引用 Temporal SDK。
 */

export const DEFAULT_TEMPORAL_ADDRESS = 'temporal:7233';

export type TemporalSettingSource = 'env' | 'system.json' | 'default';

export interface TemporalSettings {
  enabled: boolean;
  /** host:port；未配置时为 DEFAULT_TEMPORAL_ADDRESS */
  address: string;
  source: { enabled: TemporalSettingSource; address: TemporalSettingSource };
}

const TRUE_RE = /^(1|true|yes|on)$/i;

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

export function resolveTemporalSettings(
  systemConfig: Record<string, any> | undefined,
  env: Record<string, string | undefined> = process.env,
): TemporalSettings {
  const section = systemConfig && typeof systemConfig.temporal === 'object' && systemConfig.temporal
    ? systemConfig.temporal
    : {};

  let enabled = false;
  let enabledSource: TemporalSettingSource = 'default';
  const envEnabled = nonEmpty(env.TEMPORAL_ENABLED);
  if (envEnabled !== undefined) {
    enabled = TRUE_RE.test(envEnabled);
    enabledSource = 'env';
  } else if (typeof section.enabled === 'boolean') {
    enabled = section.enabled;
    enabledSource = 'system.json';
  } else if (typeof section.enabled === 'string' && nonEmpty(section.enabled)) {
    enabled = TRUE_RE.test(section.enabled.trim());
    enabledSource = 'system.json';
  }

  let address = DEFAULT_TEMPORAL_ADDRESS;
  let addressSource: TemporalSettingSource = 'default';
  const envAddress = nonEmpty(env.TEMPORAL_ADDRESS);
  const fileAddress = nonEmpty(section.address);
  if (envAddress) {
    address = envAddress;
    addressSource = 'env';
  } else if (fileAddress) {
    address = fileAddress;
    addressSource = 'system.json';
  }

  return { enabled, address, source: { enabled: enabledSource, address: addressSource } };
}

/** 解析 host:port（IPv6 写成 [::1]:7233）；格式不对返回 null */
export function parseTemporalAddress(address: string): { host: string; port: number } | null {
  const value = (address ?? '').trim();
  const m = /^\[([0-9A-Fa-f:.]+)\]:(\d{1,5})$/.exec(value) ?? /^([A-Za-z0-9.-]+):(\d{1,5})$/.exec(value);
  if (!m) return null;
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host: m[1], port };
}

/** 平台未启用 Temporal 时，`ctx.platform.temporal.getConnectionOptions()` 抛出此错误 */
export class TemporalNotEnabledError extends Error {
  readonly code = 'TEMPORAL_NOT_ENABLED';

  constructor() {
    super('TEMPORAL_NOT_ENABLED: 本实例未启用 Temporal 平台组件（system.json temporal.enabled 或环境变量 TEMPORAL_ENABLED）');
    this.name = 'TemporalNotEnabledError';
  }
}
