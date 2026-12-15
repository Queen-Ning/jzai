/**
 * 独立进程运行时（MC09）父子进程之间的方法名与消息结构。
 *
 * 父进程 → 子进程（请求）：init、activate、tools.create、tools.execute、controller.invoke、deactivate
 * 父进程 → 子进程（通知）：licenseChange
 * 子进程 → 父进程（请求）：host.llm.call、host.tools.call、host.connections.*、host.platform.call、
 *                          invocation.tools.call、invocation.connections.*、toolctx.connections.*
 * 子进程 → 父进程（通知）：host.log、tools.update、fatal
 *
 * 主体（principal）始终由父进程构造；子进程只拿到它的可序列化副本，回调时以句柄（requestId、
 * connectionsHandle）引用父进程侧的对象，父进程按句柄找回原对象执行，子进程无法伪造主体。
 */
import * as v8 from 'v8';
import type { ToolCatalogEntry } from '../../../../agent/tool-bridge/tool-provider.interface';
import type { InvocationPrincipal } from '../invocation-principal';

export const CHILD_METHODS = {
  init: 'init',
  activate: 'activate',
  toolsCreate: 'tools.create',
  toolsExecute: 'tools.execute',
  controllerInvoke: 'controller.invoke',
  deactivate: 'deactivate',
  licenseChange: 'licenseChange',
  /** 心跳（T-P-14）：返回 { ok, rssMb, uptimeSec } */
  ping: 'ping',
  /** MC16：插件经能力桥请求宿主能力时，父进程回调子进程中由 ctx.platform.sandbox.onBridgeCall 注册的处理函数 */
  sandboxBridge: 'sandbox.bridgeCall',
} as const;

/** MC16：处理函数不能经 RPC 传递，这条门面方法在父子两侧都特殊处理（子进程只传是否注册） */
export const SANDBOX_BRIDGE_METHOD_PATH = 'sandbox.onBridgeCall';

/** 代理只需要的通道能力；AppProcessHost 用一个可切换的实现在子进程重启后指向新通道 */
export interface RpcLike {
  readonly closed: boolean;
  request<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  notify(method: string, params?: unknown): void;
}

export const HOST_METHODS = {
  log: 'host.log',
  llmCall: 'host.llm.call',
  toolsCall: 'host.tools.call',
  connections: 'host.connections',
  platformCall: 'host.platform.call',
  invocationToolsCall: 'invocation.tools.call',
  invocationConnections: 'invocation.connections',
  toolCtxConnections: 'toolctx.connections',
  toolsUpdate: 'tools.update',
  fatal: 'fatal',
  /** MC07：ctx.inbox；`host.inbox.${方法}` */
  inbox: 'host.inbox',
} as const;

/** AppConnectionClient 的三个方法；`${前缀}.${方法}` 即 RPC 方法名 */
export const CONNECTION_METHODS = ['listBindings', 'describe', 'invoke'] as const;
export type ConnectionMethod = (typeof CONNECTION_METHODS)[number];

/** MC07：ctx.inbox 的方法（AppInboxClient） */
export const INBOX_METHODS = ['sendMessage', 'upsertTask'] as const;
export type InboxMethod = (typeof INBOX_METHODS)[number];

/** 应用可见的授权状态（MC11）：expired 时后端已停用，应用不会收到 */
export type AppLicenseState = 'valid' | 'readonly' | 'expired';

/** licenseChange 通知与 InitParams.license 的载荷；应用钩子 onLicenseChange 收到的是其中的 state */
export interface AppLicenseSnapshot {
  state: AppLicenseState;
  /** 只读期截止时间（ISO 8601）；不在只读期时为 null */
  readonlyUntil: string | null;
}

export const VALID_LICENSE: AppLicenseSnapshot = Object.freeze({ state: 'valid', readonlyUntil: null }) as AppLicenseSnapshot;

/** 兼容旧载荷：字符串状态或 { state } 对象；无法识别时视为 valid */
export function normalizeLicenseSnapshot(payload: unknown): AppLicenseSnapshot {
  const raw: { state?: unknown; readonlyUntil?: unknown } =
    typeof payload === 'string' ? { state: payload } : ((payload ?? {}) as { state?: unknown; readonlyUntil?: unknown });
  const state: AppLicenseState = raw.state === 'readonly' || raw.state === 'expired' ? raw.state : 'valid';
  const readonlyUntil = typeof raw.readonlyUntil === 'string' ? raw.readonlyUntil : null;
  return { state, readonlyUntil };
}

export const APP_ERROR = 'APP_ERROR';
export const TOOL_HANDLE_EXPIRED = 'TOOL_HANDLE_EXPIRED';
export const INVOCATION_EXPIRED = 'INVOCATION_EXPIRED';
export const APP_NOT_INITIALIZED = 'APP_NOT_INITIALIZED';

export interface ChildDbOptions {
  host: string;
  port: number;
  database: string;
  user: string;
  password: string;
  max: number;
}

export interface InitParams {
  appId: string;
  installDir: string;
  /** 后端入口的绝对路径 */
  entry: string;
  moduleName: string;
  /** 已解析密钥的配置 */
  config: Record<string, unknown>;
  /** 本应用角色的连接参数；未声明 database 时省略 */
  db?: ChildDbOptions;
  workspaceRoot?: string;
  shortName?: string;
  usesPlatformTools: string[];
  /** 首方门面中可调用的方法路径（如 'stageAndInstall'、'market.websiteUrl'）；空表示没有门面 */
  platformMethods: string[];
  /** 父进程能否提供连接客户端（对应 AppContext.connections） */
  hasConnections: boolean;
  /** 启动时的授权状态（MC11）；之后经 licenseChange 通知更新。缺省视为 valid */
  license?: AppLicenseSnapshot;
  /** 父进程是否为本应用提供 ctx.inbox（MC07：声明 inbox:publish 且主台有消息与待办中心）；缺省为否 */
  hasInbox?: boolean;
}

export interface ToolProviderDescriptor {
  index: number;
  toolIds: string[];
  tokenLimits?: Record<string, number>;
  catalog: ToolCatalogEntry[];
}

export interface ReadyResult {
  toolProviders: ToolProviderDescriptor[];
  /** 控制器类名 → 可调用的方法名 */
  controllers: Record<string, string[]>;
  hooks: { onActivate: boolean; onDeactivate: boolean; onLicenseChange: boolean };
}

export interface ToolContextSnapshot {
  principal?: InvocationPrincipal;
  userId?: string;
  agentKey?: string;
  userEmail?: string;
  appId?: string;
  /** 父进程侧 ToolContext.connections 的句柄 */
  connectionsHandle?: string;
}

export interface ToolsCreateParams {
  providerIndex: number;
  ctx: ToolContextSnapshot;
}

export interface ToolInstanceDescriptor {
  handle: string;
  name: string;
  label?: string;
  description: string;
  parameters: unknown;
  confirm?: boolean;
}

export interface ToolsExecuteParams {
  handle: string;
  toolCallId: string;
  params: unknown;
  /** 有 onUpdate 回调时由父进程分配，子进程以 tools.update 通知回传进度 */
  execId?: string;
}

export interface InvocationSnapshot {
  appId: string;
  requestId: string;
  principal?: InvocationPrincipal;
  userId?: string;
  roleIds: readonly string[];
  permissions: readonly string[];
  /** 调用时的授权状态（MC11），与同进程 invocation.license 相同 */
  license?: AppLicenseSnapshot;
}

export interface ControllerInvokeParams {
  className: string;
  method: string;
  body: unknown;
  invocation: InvocationSnapshot;
}

/** 跨进程传递的错误细节：用于在另一端还原与同进程一致的错误对象 */
export interface AppErrorData {
  name?: string;
  /** 原错误的 code（如 pg 的 '23505'），不一定符合 RPC 错误码格式 */
  code?: string | number;
  /** HttpException 的 getStatus()，或错误上的 status / statusCode */
  status?: number;
  /** HttpException 的 getResponse()（字符串或可 JSON 化的对象） */
  response?: unknown;
  /** 类 axios 错误的 response.status（ToolBridge 的错误分类会读取它） */
  responseStatus?: number;
}

const RPC_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function isRemoteError(err: unknown): err is { name: 'RpcError'; code: string; message: string; data?: AppErrorData } {
  return !!err && typeof err === 'object' && (err as { name?: unknown }).name === 'RpcError';
}

/**
 * 把任意抛出值转成可经 RpcChannel 传递的错误（两端都用：子进程编码应用代码的错误，
 * 父进程编码宿主回调的错误）。RPC 错误码只接受大写格式，不符合时用 APP_ERROR，原 code 放进 data。
 * 已经是对端传来的 RpcError 时原样转交，错误细节不在中转时丢失。
 */
export function encodeAppError(err: unknown): Error & { code: string; data: AppErrorData } {
  if (isRemoteError(err)) {
    return Object.assign(new Error(err.message), { code: err.code, data: { ...(err.data ?? {}) } });
  }
  const e = (err ?? {}) as Record<string, any>;
  const message = typeof e.message === 'string' ? e.message : String(err);
  const data: AppErrorData = {};
  if (typeof e.name === 'string') data.name = e.name;
  if (typeof e.code === 'string' || typeof e.code === 'number') data.code = e.code;
  let status: unknown = e.status ?? e.statusCode;
  if (typeof e.getStatus === 'function') {
    try {
      status = e.getStatus();
    } catch {
      /* ignore */
    }
  }
  if (typeof status === 'number' && Number.isInteger(status)) data.status = status;
  if (typeof e.getResponse === 'function') {
    try {
      const response = toJsonSafe(e.getResponse());
      if (response !== undefined) data.response = response;
    } catch {
      /* ignore */
    }
  } else if (typeof e.response?.status === 'number') {
    data.responseStatus = e.response.status;
  }
  const code = typeof e.code === 'string' && RPC_CODE_RE.test(e.code) ? e.code : APP_ERROR;
  return Object.assign(new Error(message), { code, data });
}

/**
 * 把对端传来的 RpcError 还原成普通 Error：name、message、code、status 与同进程时一致；
 * HttpException 的 getResponse()、getStatus() 以同名方法提供。不依赖 Nest，子进程也可用。
 * 通道类错误（RPC_TIMEOUT、APP_PROCESS_EXITED 等）没有 data，原样返回。
 */
export function decodeRemoteError(err: unknown): unknown {
  if (!isRemoteError(err) || !err.data || typeof err.data !== 'object') return err;
  const d = err.data;
  const out = new Error(err.message ?? 'App error') as Error & Record<string, any>;
  if (d.name) out.name = d.name;
  if (d.code !== undefined) out.code = d.code;
  else if (err.code && err.code !== APP_ERROR) out.code = err.code;
  if (d.status !== undefined) out.status = d.status;
  if (d.response !== undefined) {
    const response = d.response;
    const status = d.status;
    out.response = response;
    out.getResponse = () => response;
    if (status !== undefined) out.getStatus = () => status;
  } else if (d.responseStatus !== undefined) {
    out.response = { status: d.responseStatus };
  }
  return out;
}

function toJsonSafe(value: unknown): unknown {
  if (value === undefined || typeof value === 'string') return value;
  const json = JSON.stringify(value);
  return json === undefined ? undefined : JSON.parse(json);
}

/**
 * 子进程侧：保证值可经 advanced 序列化传递。能直接克隆就原样返回（保留 Date、Buffer 等），
 * 含函数等不可克隆成员时退回 JSON 形态（与 HTTP 响应的 JSON 序列化结果一致）。
 */
export function toTransferable<T>(value: T): T {
  if (value === undefined) return value;
  try {
    v8.serialize(value);
    return value;
  } catch {
    const json = JSON.stringify(value);
    return (json === undefined ? undefined : JSON.parse(json)) as T;
  }
}

/** 列出首方门面中可调用的方法路径（自身属性，最多两层），用于 init 与父进程侧的白名单 */
export function listPlatformMethods(facade: unknown): string[] {
  if (!facade || typeof facade !== 'object') return [];
  const out: string[] = [];
  for (const [key, value] of Object.entries(facade as Record<string, unknown>)) {
    if (typeof value === 'function') {
      out.push(key);
    } else if (value && typeof value === 'object' && !Array.isArray(value)) {
      for (const [sub, fn] of Object.entries(value as Record<string, unknown>)) {
        if (typeof fn === 'function') out.push(`${key}.${sub}`);
      }
    }
  }
  return out.sort();
}
