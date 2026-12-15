/**
 * 主台与插件 runner 进程之间的协议（runner 协议 v1，MC16 / T-P-23）。
 * 消息格式沿用 RpcChannel（Node IPC，serialization: 'advanced'）。
 * 本文件不能引用 node_modules 中的包：runner 在权限模型下只能读取主台编译产物。
 */

export const RUNNER_PROTOCOL = 1;

/** 主台 → runner */
export const RUNNER_METHODS = {
  hello: 'runner.hello',
  prepare: 'runner.prepare',
  invoke: 'runner.invoke',
  dispose: 'runner.dispose',
  ping: 'runner.ping',
} as const;

/** runner → 主台 */
export const RUNNER_HOST_METHODS = {
  /** 插件调用 host.call：params { call, capability, input }，返回 BridgeReply */
  bridgeCall: 'bridge.call',
  /** 插件调用 host.http：params { call, connection, operation, request }，返回 BridgeReply */
  bridgeHttp: 'bridge.http',
  /** 插件日志（notify）：{ call, level, message } */
  pluginLog: 'plugin.log',
} as const;

export interface HelloParams {
  maxInstances: number;
  /** 自检：runner 报告这些路径是否可读（应全部不可读，如主台 config/、工作区） */
  probeReadPaths?: string[];
}

export interface HelloResult {
  protocol: number;
  node: string;
  transpiler: string;
  abi: string;
  permissionModel: boolean;
  pid: number;
  /** 权限模型下的自检结果（只报告是否允许，不读取内容） */
  self: {
    readable: Record<string, boolean>;
    canWrite: boolean;
    canSpawn: boolean;
    envKeys: string[];
  };
}

export interface PrepareParams {
  handle: string;
  bytes: Uint8Array;
  mode: 'pure' | 'bridged';
  memoryBytes: number;
}

export interface PrepareResult {
  /** 转译器报告的 import（不带版本） */
  imports: string[];
  /** 绑定代码实际使用的 host 函数 */
  hostFunctions: string[];
  coreModules: number;
  glueBytes: number;
  prepareMs: number;
}

export interface InvokeParams {
  call: string;
  handle: string;
  /** 只复用同一应用的 Worker */
  pool: string;
  entry: string;
  input: string;
  cpuMs: number;
  timeoutMs: number;
  maxOutputBytes: number;
  maxBridgeReplyBytes: number;
}

export type InvokeOutcome =
  | { ok: true; output: string; cpuMs: number; wallMs: number }
  | { ok: false; code: string; message: string; pluginCode?: string; cpuMs: number; wallMs: number };

/** 桥调用的回复：与转译器绑定代码约定的 result 形状一致；val 为 JSON 文本 */
export type BridgeReply = { tag: 'ok'; val: string } | { tag: 'err'; val: string };

export function bridgeError(code: string, message: string): BridgeReply {
  return { tag: 'err', val: JSON.stringify({ code, message }) };
}

/** runner 内部的执行失败码（与 sandbox.types 中的同名码一致） */
export const RUNNER_CODES = {
  notFound: 'PLUGIN_ARTIFACT_NOT_FOUND',
  invalid: 'PLUGIN_ARTIFACT_INVALID',
  importDenied: 'PLUGIN_IMPORT_NOT_ALLOWED',
  exportMissing: 'PLUGIN_EXPORT_MISSING',
  memoryTooLarge: 'PLUGIN_MEMORY_TOO_LARGE',
  instantiate: 'PLUGIN_INSTANTIATE_FAILED',
  pluginError: 'PLUGIN_ERROR',
  trap: 'PLUGIN_TRAP',
  fuel: 'PLUGIN_FUEL_EXHAUSTED',
  memory: 'PLUGIN_MEMORY_LIMIT',
  timeout: 'PLUGIN_TIMEOUT',
  cancelled: 'PLUGIN_CANCELLED',
  outputInvalid: 'PLUGIN_OUTPUT_INVALID',
  outputTooLarge: 'PLUGIN_OUTPUT_TOO_LARGE',
  bridgeTimeout: 'PLUGIN_BRIDGE_TIMEOUT',
  bridgeUnavailable: 'PLUGIN_BRIDGE_UNAVAILABLE',
} as const;

/** Worker 线程消息 */
export type ToWorker =
  | { type: 'load'; handle: string; glue: string; modules: Array<[string, WebAssembly.Module]>; memoryBytes: number; bridged: boolean }
  | { type: 'run'; call: string; handle: string; entry: string; input: string; maxOutputBytes: number; probe?: boolean }
  | { type: 'unload'; handle: string };

export type FromWorker =
  | { type: 'loaded'; handle: string; ok: true }
  | { type: 'loaded'; handle: string; ok: false; message: string }
  | { type: 'bridge'; call: string; method: 'call' | 'http'; args: string[] }
  | { type: 'log'; call: string; level: number; message: string }
  | { type: 'done'; call: string; ok: true; output: string }
  | { type: 'done'; call: string; ok: false; code: string; message: string; pluginCode?: string };

/** Worker 与主线程共享的桥回复缓冲区布局：Int32[0] 状态（0 等待、1 就绪），Int32[1] 字节数，偏移 8 起为 UTF-8 */
export const BRIDGE_BUFFER_HEADER = 8;
