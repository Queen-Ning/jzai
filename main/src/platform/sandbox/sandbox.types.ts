/**
 * 隔离插件运行平台（MC16，企业套件 T-P-23）的公共类型与错误码。
 *
 * 运行时：Node 自带的 V8 WebAssembly 引擎。插件制品是 WebAssembly Component，在独立的 runner 进程中
 * 由随主台发行的转译器（jco-transpile 0.22.0）转成 core 模块与绑定代码后执行；runner 进程开启 Node
 * 权限模型，环境变量为空，不持有数据库凭据、工作区路径、应用密钥。插件只能导入 host ABI v1
 * （wit/jianzhi-plugin.wit）中的三个函数。
 */
import { z } from 'zod';

/** host ABI 版本（import 名 jianzhi:plugin/host@1.0.x） */
export const HOST_ABI_VERSION = '1.0.0';
export const HOST_INTERFACE = 'jianzhi:plugin/host';
/** runner 协议版本：父进程与 runner 不一致时拒绝使用 */
export const RUNNER_PROTOCOL_VERSION = 1;
/** 随主台发行的转译器版本（runner/vendor） */
export const TRANSPILER_VERSION = 'jco-transpile 0.22.0';

/** pure：事务内点位，没有任何 import；bridged：事务外点位，可调用能力桥与 HTTP 桥 */
export type SandboxArtifactMode = 'pure' | 'bridged';

export const SANDBOX_ERROR_CODES = [
  'SANDBOX_NOT_ENABLED',
  'PLUGIN_NOT_COMPONENT',
  'PLUGIN_DIGEST_MISMATCH',
  'PLUGIN_ARTIFACT_TOO_LARGE',
  'PLUGIN_IMPORT_NOT_ALLOWED',
  'PLUGIN_EXPORT_MISSING',
  'PLUGIN_ARTIFACT_INVALID',
  'PLUGIN_MEMORY_TOO_LARGE',
  'PLUGIN_INSTANTIATE_FAILED',
  'PLUGIN_ARTIFACT_NOT_FOUND',
  'PLUGIN_ENTRY_UNKNOWN',
  'PLUGIN_INPUT_INVALID',
  'PLUGIN_OUTPUT_INVALID',
  'PLUGIN_OUTPUT_TOO_LARGE',
  'PLUGIN_ERROR',
  'PLUGIN_TRAP',
  'PLUGIN_FUEL_EXHAUSTED',
  'PLUGIN_MEMORY_LIMIT',
  'PLUGIN_TIMEOUT',
  'PLUGIN_CANCELLED',
  'PLUGIN_RUNTIME_EXITED',
  'PLUGIN_RUNTIME_UNAVAILABLE',
  'PLUGIN_BUSY',
  'PLUGIN_CIRCUIT_OPEN',
  'PLUGIN_ARTIFACT_DISPOSED',
  'PLUGIN_CAPABILITY_NOT_GRANTED',
  'PLUGIN_BRIDGE_UNAVAILABLE',
  'PLUGIN_BRIDGE_CALL_LIMIT',
  'PLUGIN_BRIDGE_INPUT_TOO_LARGE',
  'PLUGIN_BRIDGE_INPUT_INVALID',
  'PLUGIN_BRIDGE_TIMEOUT',
  'PLUGIN_BRIDGE_HOST_ERROR',
  'PLUGIN_HTTP_OPERATION_UNKNOWN',
  'PLUGIN_HTTP_REQUEST_INVALID',
  'PLUGIN_HTTP_DESTINATION_BLOCKED',
  'PLUGIN_HTTP_CREDENTIAL_MISSING',
  'PLUGIN_HTTP_RESPONSE_TOO_LARGE',
  'PLUGIN_HTTP_FAILED',
  'FORBIDDEN',
] as const;
export type SandboxErrorCode = (typeof SANDBOX_ERROR_CODES)[number];

/**
 * 平台侧拒绝（制品不合规、未启用、越权等）。code 符合 RPC 错误码格式，经独立进程 RPC 传回时保留。
 * 插件执行本身的失败（超时、trap、插件返回错误）不抛出，而是在 SandboxInvokeResult 中返回。
 */
export class SandboxError extends Error {
  readonly status: number;
  constructor(readonly code: SandboxErrorCode, message: string, readonly detail?: Record<string, unknown>) {
    super(`${code}: ${message}`);
    this.name = 'SandboxError';
    this.status = statusFor(code);
  }
  getStatus(): number {
    return this.status;
  }
  getResponse(): Record<string, unknown> {
    return { statusCode: this.status, code: this.code, message: this.message, ...(this.detail ? { detail: this.detail } : {}) };
  }
}

function statusFor(code: SandboxErrorCode): number {
  switch (code) {
    case 'SANDBOX_NOT_ENABLED':
    case 'PLUGIN_RUNTIME_UNAVAILABLE':
    case 'PLUGIN_CIRCUIT_OPEN':
    case 'PLUGIN_BUSY':
      return 503;
    case 'PLUGIN_ARTIFACT_NOT_FOUND':
      return 404;
    case 'FORBIDDEN':
      return 403;
    default:
      return 400;
  }
}

// ── 制品 ──

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ENTRY_RE = /^[a-z][a-z0-9-]{0,63}$/;
const CAPABILITY_RE = /^[a-z][a-z0-9_.:-]{0,127}$/;

export const sandboxLimitsSchema = z.object({
  /** 线性内存上限 */
  memoryMb: z.number().int().min(1).max(4096).optional(),
  /**
   * fuel：V8 没有指令计量，按「执行插件代码的时间」计（不含等待能力桥的时间），毫秒
   */
  cpuMs: z.number().int().min(1).max(600_000).optional(),
  /** 墙钟时间（含能力桥等待），毫秒 */
  timeoutMs: z.number().int().min(1).max(600_000).optional(),
  /** 一次调用中能力桥与 HTTP 桥的调用总数 */
  maxBridgeCalls: z.number().int().min(0).max(1000).optional(),
  /** 输出 JSON 文本的字节数 */
  maxOutputBytes: z.number().int().min(1).max(16 * 1048576).optional(),
}).strict();
export type SandboxLimits = z.infer<typeof sandboxLimitsSchema>;

export const httpOperationRefSchema = z.object({
  connectionId: z.string().min(1).max(128),
  operationId: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
}).strict();
export type HttpOperationRef = z.infer<typeof httpOperationRefSchema>;

export const sandboxArtifactInputSchema = z.object({
  /** 插件所属的托管应用（manifest.tags 含 hosted-by:{调用方}） */
  appId: z.string().min(1).max(200),
  /** 托管应用版本：disposeVersion 按版本回收 */
  version: z.string().min(1).max(64),
  artifactId: z.string().regex(ID_RE),
  /** 制品摘要，sha256:<hex>；与字节不符时拒绝 */
  digest: z.string().regex(DIGEST_RE),
  mode: z.enum(['pure', 'bridged']),
  /** 入口及其输入输出 JSON Schema（可省略 schema） */
  entries: z.record(z.string().regex(ENTRY_RE), z.object({
    inputSchema: z.record(z.string(), z.unknown()).optional(),
    outputSchema: z.record(z.string(), z.unknown()).optional(),
  }).strict()).refine(e => Object.keys(e).length >= 1 && Object.keys(e).length <= 64, 'entries must have 1 to 64 items'),
  limits: sandboxLimitsSchema.optional(),
  /** 制品申请的能力（bridged）；调用时的 bridgePolicy 只能是它的子集 */
  capabilities: z.array(z.string().regex(CAPABILITY_RE)).max(64).optional(),
  /** 制品申请的 HTTP 操作（bridged） */
  http: z.array(httpOperationRefSchema).max(32).optional(),
}).strict();
export type SandboxArtifactInput = z.input<typeof sandboxArtifactInputSchema> & {
  /** 制品字节（Uint8Array，或 base64 文本） */
  bytes: Uint8Array | string;
};

export interface SandboxArtifact {
  handle: string;
  hostAppId: string;
  appId: string;
  version: string;
  artifactId: string;
  digest: string;
  mode: SandboxArtifactMode;
  abi: string;
  entries: string[];
  capabilities: string[];
  http: HttpOperationRef[];
  limits: Required<SandboxLimits>;
  imports: string[];
  sizeBytes: number;
  preparedAt: string;
  /** 连续运行失败次数达到阈值后熔断，到 circuitOpenUntil 之前拒绝调用 */
  circuitOpenUntil: string | null;
}

// ── 调用 ──

const capabilityGrantSchema = z.union([
  z.string().regex(CAPABILITY_RE),
  z.object({
    id: z.string().regex(CAPABILITY_RE),
    maxCalls: z.number().int().min(1).max(1000).optional(),
    timeoutMs: z.number().int().min(1).max(120_000).optional(),
    maxInputBytes: z.number().int().min(1).max(1048576).optional(),
  }).strict(),
]);

export const bridgePolicySchema = z.object({
  /** 本次调用开放的能力（宿主按能力批准与当前用户权限决定） */
  capabilities: z.array(capabilityGrantSchema).max(64).optional(),
  /** 本次调用开放的 HTTP 操作 */
  http: z.array(httpOperationRefSchema.extend({ maxCalls: z.number().int().min(1).max(100).optional() }).strict()).max(32).optional(),
}).strict();
export type SandboxBridgePolicy = z.infer<typeof bridgePolicySchema>;

export const sandboxInvokeRequestSchema = z.object({
  entry: z.string().regex(ENTRY_RE),
  /** 任意 JSON 值；序列化后交给插件 */
  input: z.unknown(),
  /** 插件代表的用户：HTTP 桥按它检查连接权限并取用户级凭据；能力桥把它交给宿主 */
  userId: z.string().min(1).max(100).optional(),
  bridgePolicy: bridgePolicySchema.optional(),
  /** 同一制品、入口与幂等键的调用只执行一次，重复调用得到同一结果（15 分钟内） */
  idempotencyKey: z.string().min(1).max(200).optional(),
  /** 调用可安全重做：runner 退出时自动重试一次 */
  idempotent: z.boolean().optional(),
  /** 透传给能力桥处理函数的可序列化上下文（如记录 id）；不交给插件 */
  context: z.record(z.string(), z.unknown()).optional(),
  /** 只能比制品限额更严 */
  cpuMs: z.number().int().min(1).max(600_000).optional(),
  timeoutMs: z.number().int().min(1).max(600_000).optional(),
}).strict();
export type SandboxInvokeRequest = z.input<typeof sandboxInvokeRequestSchema>;

export interface SandboxInvokeStats {
  wallMs: number;
  cpuMs: number;
  bridgeCalls: number;
}

export type SandboxInvokeResult =
  | ({ ok: true; output: unknown; deduplicated?: boolean } & SandboxInvokeStats)
  | ({ ok: false; error: { code: SandboxErrorCode; message: string; pluginCode?: string }; deduplicated?: boolean } & SandboxInvokeStats);

/** 能力桥处理函数收到的调用（宿主在其中按制品申请、能力批准与用户权限判定） */
export interface SandboxBridgeCall {
  sessionId: string;
  hostAppId: string;
  appId: string;
  version: string;
  artifactId: string;
  /** 正在运行的制品的真实摘要（由平台计算，不取自调用方声明） */
  digest: string;
  entry: string;
  capability: string;
  /** 插件给出的输入（已解析的 JSON） */
  input: unknown;
  userId?: string;
  /** 由调用的幂等键、能力与本次调用中的序号得出；调用没有幂等键时省略 */
  idempotencyKey?: string;
  context?: Record<string, unknown>;
}

export type SandboxBridgeHandler = (call: SandboxBridgeCall) => Promise<unknown> | unknown;

export interface SandboxHealth {
  enabled: boolean;
  runner: {
    state: 'stopped' | 'starting' | 'healthy' | 'degraded';
    pid?: number;
    restarts: number;
    detail?: string;
    startedAt?: string;
    rssMb?: number;
  };
  versions: { node: string; transpiler: string; abi: string; protocol: number };
  artifacts: number;
  activeInvocations: number;
  openCircuits: string[];
  integrity: { ok: boolean; detail?: string };
}
