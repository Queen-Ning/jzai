/**
 * 隔离插件运行平台配置（MC16，企业套件 T-P-23）。
 *
 * 来源：system.json 的 `sandbox` 一节；环境变量 SANDBOX_ENABLED 非空时覆盖 enabled（空串视为未设置）。
 * 每次使用时重新解析，修改 system.json 后新的调用即按新配置执行（runner 的实例数等在下次拉起时生效）。
 * 未启用时不拉起 runner，ctx.platform.sandbox 的 prepare 与 invoke 抛出 SANDBOX_NOT_ENABLED。
 */

export interface SandboxSettings {
  enabled: boolean;
  /** 自定义 runner 入口（绝对路径）；省略时用随主台发行的 runner */
  runnerPath?: string;
  /** 同时执行的插件调用数（runner 中的 Worker 数） */
  maxInstances: number;
  /** 排队等待执行的调用数上限，超过返回 PLUGIN_BUSY */
  maxQueue: number;
  defaultMemoryMb: number;
  /** fuel：插件代码的执行时间（不含等待能力桥），毫秒 */
  defaultCpuMs: number;
  /** 墙钟时间，毫秒 */
  defaultTimeoutMs: number;
  defaultMaxBridgeCalls: number;
  defaultMaxOutputBytes: number;
  maxArtifactMb: number;
  /** 平台中保留的制品数上限 */
  maxArtifacts: number;
  /** runner 进程主线程的 JS 堆上限 */
  runnerMemoryMb: number;
  /** 连续失败多少次熔断，以及熔断时长 */
  circuitThreshold: number;
  circuitCooldownMs: number;
  source: { enabled: 'env' | 'system.json' | 'default' };
}

export const SANDBOX_DEFAULTS = Object.freeze({
  maxInstances: 4,
  maxQueue: 32,
  defaultMemoryMb: 64,
  defaultCpuMs: 2_000,
  defaultTimeoutMs: 10_000,
  defaultMaxBridgeCalls: 20,
  defaultMaxOutputBytes: 1_048_576,
  maxArtifactMb: 16,
  maxArtifacts: 200,
  runnerMemoryMb: 512,
  circuitThreshold: 5,
  circuitCooldownMs: 60_000,
});

const TRUE_RE = /^(1|true|yes|on)$/i;

function nonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function intIn(value: unknown, fallback: number, min: number, max: number): number {
  const n = typeof value === 'string' && value.trim() ? Number(value) : value;
  return typeof n === 'number' && Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

export function resolveSandboxSettings(
  systemConfig: Record<string, any> | undefined,
  env: Record<string, string | undefined> = process.env,
): SandboxSettings {
  const s = systemConfig && typeof systemConfig.sandbox === 'object' && systemConfig.sandbox ? systemConfig.sandbox : {};
  let enabled = false;
  let source: SandboxSettings['source']['enabled'] = 'default';
  const envEnabled = nonEmpty(env.SANDBOX_ENABLED);
  if (envEnabled !== undefined) {
    enabled = TRUE_RE.test(envEnabled);
    source = 'env';
  } else if (typeof s.enabled === 'boolean') {
    enabled = s.enabled;
    source = 'system.json';
  } else if (nonEmpty(s.enabled)) {
    enabled = TRUE_RE.test(String(s.enabled).trim());
    source = 'system.json';
  }
  const d = SANDBOX_DEFAULTS;
  return {
    enabled,
    runnerPath: nonEmpty(s.runnerPath),
    maxInstances: intIn(s.maxInstances, d.maxInstances, 1, 64),
    maxQueue: intIn(s.maxQueue, d.maxQueue, 0, 10_000),
    defaultMemoryMb: intIn(s.defaultMemoryMb, d.defaultMemoryMb, 1, 4096),
    defaultCpuMs: intIn(s.defaultCpuMs ?? s.defaultFuel, d.defaultCpuMs, 1, 600_000),
    defaultTimeoutMs: intIn(s.defaultTimeoutMs, d.defaultTimeoutMs, 1, 600_000),
    defaultMaxBridgeCalls: intIn(s.defaultMaxBridgeCalls, d.defaultMaxBridgeCalls, 0, 1000),
    defaultMaxOutputBytes: intIn(s.defaultMaxOutputBytes, d.defaultMaxOutputBytes, 1, 16 * 1048576),
    maxArtifactMb: intIn(s.maxArtifactMb, d.maxArtifactMb, 1, 256),
    maxArtifacts: intIn(s.maxArtifacts, d.maxArtifacts, 1, 10_000),
    runnerMemoryMb: intIn(s.runnerMemoryMb, d.runnerMemoryMb, 64, 16_384),
    circuitThreshold: intIn(s.circuitThreshold, d.circuitThreshold, 1, 1000),
    circuitCooldownMs: intIn(s.circuitCooldownMs, d.circuitCooldownMs, 1_000, 3_600_000),
    source: { enabled: source },
  };
}
