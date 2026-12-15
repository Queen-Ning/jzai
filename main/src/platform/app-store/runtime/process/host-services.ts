/**
 * 父进程侧：处理子进程的回调请求（MC09）。
 *
 * 子进程能做的只是「请父进程用某个已有对象做某件事」：
 * - 应用级能力（日志、模型、平台工具、连接、首方门面）委托给父进程为该应用构造的宿主上下文，
 *   与同进程运行时 AppContext 的白名单与主体完全相同；
 * - 请求级能力（invocation.tools、invocation.connections、ToolContext.connections）按句柄找回
 *   父进程侧的原对象执行。句柄由父进程生成、只在本进程有效，子进程无法构造主体。
 */
import * as crypto from 'crypto';
import type { AppConnectionClient } from '../../../../agent/tool-bridge/tool-provider.interface';
import type { AppPlatformFacade } from '../../services/app-platform.service';
import type { AppInboxClient } from '../../../inbox/inbox.types';
import type { AppContext, LlmCallOptions, LlmResult } from '../app-context';
import { RpcChannel, RpcError, RpcRequestHandler } from './rpc-channel';
import {
  CONNECTION_METHODS,
  ConnectionMethod,
  HOST_METHODS,
  INBOX_METHODS,
  INVOCATION_EXPIRED,
  CHILD_METHODS,
  SANDBOX_BRIDGE_METHOD_PATH,
  decodeRemoteError,
  encodeAppError,
  listPlatformMethods,
} from './protocol';

/** MC16：父进程等待子进程能力桥处理函数的上限（能力桥自身另有更短的单次超时） */
const SANDBOX_BRIDGE_TIMEOUT_MS = 120_000;

/** 宿主上下文：子进程回调最终落到这里，与 AppContext 的同名成员语义一致 */
export interface HostContext {
  logger: { log(msg: string): void; warn(msg: string): void; error(msg: string): void };
  llm: { call(opts: LlmCallOptions): Promise<LlmResult> };
  tools: { call(name: string, params: unknown): Promise<unknown> };
  /** 不可用时为 undefined（AppContext.connections 此时会抛错） */
  connections?: AppConnectionClient;
  platform?: AppPlatformFacade;
  /** MC07：未声明 inbox:publish 或主台没有消息与待办中心时为 undefined */
  inbox?: AppInboxClient;
}

/** 由同进程版本的 AppContext 得到宿主上下文：子进程的回调与同进程调用走同一段代码 */
export function hostContextFromAppContext(ctx: AppContext): HostContext {
  let connections: AppConnectionClient | undefined;
  try {
    connections = ctx.connections;
  } catch {
    connections = undefined;
  }
  return { logger: ctx.logger, llm: ctx.llm, tools: ctx.tools, connections, platform: ctx.platform, inbox: ctx.inbox };
}

/** 请求级回调对象（invoke 的 invocation）与工具上下文连接客户端的句柄表 */
export interface InvocationCallbacks {
  tools?: { call(name: string, params: unknown): Promise<unknown> };
  connections?: AppConnectionClient;
}

const CONNECTION_HANDLE_TTL_MS = 10 * 60_000;

export class HostCallbackRegistry {
  private readonly invocations = new Map<string, InvocationCallbacks>();
  private readonly connections = new Map<string, { client: AppConnectionClient; expiresAt: number }>();
  private readonly updates = new Map<string, (update: unknown) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  registerInvocation(requestId: string, callbacks: InvocationCallbacks): void {
    this.invocations.set(requestId, callbacks);
  }

  releaseInvocation(requestId: string): void {
    this.invocations.delete(requestId);
  }

  getInvocation(requestId: unknown): InvocationCallbacks {
    const found = typeof requestId === 'string' ? this.invocations.get(requestId) : undefined;
    if (!found) throw new RpcError(INVOCATION_EXPIRED, `Invocation ${String(requestId)} is no longer active`);
    return found;
  }

  /** 同一个连接客户端对象复用同一句柄，避免每次 createTools 都新增条目 */
  registerConnections(client: AppConnectionClient): string {
    this.sweep();
    for (const [handle, entry] of this.connections) {
      if (entry.client === client) {
        entry.expiresAt = this.now() + CONNECTION_HANDLE_TTL_MS;
        return handle;
      }
    }
    const handle = `c_${crypto.randomUUID()}`;
    this.connections.set(handle, { client, expiresAt: this.now() + CONNECTION_HANDLE_TTL_MS });
    return handle;
  }

  getConnections(handle: unknown): AppConnectionClient {
    const entry = typeof handle === 'string' ? this.connections.get(handle) : undefined;
    if (!entry || entry.expiresAt <= this.now()) {
      if (typeof handle === 'string') this.connections.delete(handle);
      throw new RpcError(INVOCATION_EXPIRED, 'Tool context connection handle is no longer active');
    }
    entry.expiresAt = this.now() + CONNECTION_HANDLE_TTL_MS;
    return entry.client;
  }

  registerUpdate(listener: (update: unknown) => void): string {
    const execId = `u_${crypto.randomUUID()}`;
    this.updates.set(execId, listener);
    return execId;
  }

  releaseUpdate(execId: string): void {
    this.updates.delete(execId);
  }

  emitUpdate(execId: unknown, update: unknown): void {
    if (typeof execId !== 'string') return;
    this.updates.get(execId)?.(update);
  }

  /** 诊断：当前句柄数 */
  sizes(): { invocations: number; connections: number; updates: number } {
    return { invocations: this.invocations.size, connections: this.connections.size, updates: this.updates.size };
  }

  private sweep(): void {
    const now = this.now();
    for (const [handle, entry] of this.connections) if (entry.expiresAt <= now) this.connections.delete(handle);
  }
}

export interface HostServicesOptions {
  appId: string;
  host: HostContext;
  registry: HostCallbackRegistry;
  /** 子进程报告致命错误时调用（T-P-14 用于记录与重启） */
  onFatal?: (info: { kind?: string; message?: string }) => void;
}

const LOG_LEVELS = new Set(['log', 'warn', 'error']);

export function registerHostServices(channel: RpcChannel, options: HostServicesOptions): void {
  const { host, registry } = options;
  const platformMethods = new Set(listPlatformMethods(host.platform));
  // 宿主回调抛出的错误（如 ForbiddenException）带上 name、status、response 传回子进程，
  // 子进程再抛回父进程时仍能还原成同样的 HTTP 状态
  const rpc = {
    onNotify: channel.onNotify.bind(channel),
    onRequest(method: string, handler: RpcRequestHandler) {
      channel.onRequest(method, async (params, ctx) => {
        try {
          return await handler(params, ctx);
        } catch (err) {
          if (err instanceof RpcError && !(err as any).data) throw err;
          throw encodeAppError(err);
        }
      });
    },
  };

  rpc.onNotify(HOST_METHODS.log, (p: { level?: string; message?: unknown }) => {
    const level = (LOG_LEVELS.has(p?.level ?? '') ? p.level : 'log') as 'log' | 'warn' | 'error';
    host.logger[level](String(p?.message ?? ''));
  });
  rpc.onNotify(HOST_METHODS.toolsUpdate, (p: { execId?: unknown; update?: unknown }) => registry.emitUpdate(p?.execId, p?.update));
  rpc.onNotify(HOST_METHODS.fatal, (p: { kind?: string; message?: string }) => {
    host.logger.error(`app process fatal (${p?.kind ?? 'unknown'}): ${p?.message ?? ''}`);
    options.onFatal?.(p ?? {});
  });

  rpc.onRequest(HOST_METHODS.llmCall, (opts: LlmCallOptions) => host.llm.call(opts));
  rpc.onRequest(HOST_METHODS.toolsCall, (p: { name: string; params: unknown }) => host.tools.call(p?.name, p?.params));

  for (const method of CONNECTION_METHODS) {
    rpc.onRequest(`${HOST_METHODS.connections}.${method}`, (p: any) => {
      if (!host.connections) throw new Error('Connection binding service not available');
      return callConnection(host.connections, method, p);
    });
    rpc.onRequest(`${HOST_METHODS.invocationConnections}.${method}`, (p: any) => {
      const inv = registry.getInvocation(p?.requestId);
      if (!inv.connections) throw new Error('Connection binding service not available');
      return callConnection(inv.connections, method, p);
    });
    rpc.onRequest(`${HOST_METHODS.toolCtxConnections}.${method}`, (p: any) =>
      callConnection(registry.getConnections(p?.handle), method, p));
  }

  // MC07：ctx.inbox 由父进程绑定 appId，子进程只能传入消息与任务内容
  for (const method of INBOX_METHODS) {
    rpc.onRequest(`${HOST_METHODS.inbox}.${method}`, (p: { input?: unknown }) => {
      if (!host.inbox) throw new Error(`Inbox is not available for app ${options.appId}`);
      return method === 'sendMessage' ? host.inbox.sendMessage(p?.input as any) : host.inbox.upsertTask(p?.input as any);
    });
  }

  rpc.onRequest(HOST_METHODS.invocationToolsCall, (p: { requestId?: string; name: string; params: unknown }) => {
    const inv = registry.getInvocation(p?.requestId);
    if (!inv.tools) throw new Error('Platform tool service is unavailable');
    return inv.tools.call(p.name, p.params);
  });

  rpc.onRequest(HOST_METHODS.platformCall, (p: { path?: unknown; args?: unknown }) => {
    const methodPath = typeof p?.path === 'string' ? p.path : '';
    if (!host.platform || !platformMethods.has(methodPath)) {
      throw new Error(`Platform method not available for app ${options.appId}: ${methodPath}`);
    }
    if (methodPath === SANDBOX_BRIDGE_METHOD_PATH) {
      // MC16：处理函数留在子进程；父进程注册一个经本通道回调子进程的代理（子进程重启后由新进程重新注册）
      const enable = Array.isArray(p?.args) && p.args[0] === true;
      const proxy = enable
        ? async (call: unknown) => {
            try {
              return await channel.request(CHILD_METHODS.sandboxBridge, call, { timeoutMs: SANDBOX_BRIDGE_TIMEOUT_MS });
            } catch (err) {
              throw decodeRemoteError(err);
            }
          }
        : null;
      return host.platform.sandbox!.onBridgeCall(proxy);
    }
    const [head, tail] = methodPath.split('.');
    const owner: any = tail ? (host.platform as any)[head] : host.platform;
    const fn = owner[tail ?? head];
    const args = Array.isArray(p?.args) ? p.args : [];
    return fn.apply(owner, args);
  });
}

function callConnection(client: AppConnectionClient, method: ConnectionMethod, p: any): Promise<unknown> {
  switch (method) {
    case 'listBindings':
      return client.listBindings();
    case 'describe':
      return client.describe(p?.bindingId);
    case 'invoke':
      return client.invoke(p?.bindingId, p?.params);
  }
}
