/**
 * RpcChannel —— 独立进程运行时（MC09）的父子进程双向 RPC。
 *
 * 线协议（经 Node IPC，fork 时须指定 serialization: 'advanced'，Date/Buffer/BigInt/Map 原样往返）：
 *   request  { $rpc: 1, kind: 'request',  id, method, params }
 *   response { $rpc: 1, kind: 'response', id, result } | { ..., error: { code, message, data? } }
 *   notify   { $rpc: 1, kind: 'notify',   method, params }
 * 取消为通知 `$/cancel { id }`：请求方立即以 RPC_CANCELLED 失败，被调方的 handler 经 AbortSignal 感知。
 * 对端退出（或通道关闭）时，全部挂起请求以 APP_PROCESS_EXITED 失败，之后的请求立即失败。
 *
 * 两端对称：父进程用 fromChildProcess(child)，子进程用 fromParentProcess()。
 * 不带 `$rpc: 1` 的 IPC 消息被忽略（同一 IPC 通道上可能还有其他消息）。
 */
import type { ChildProcess } from 'child_process';
import * as v8 from 'v8';

export const RPC_TIMEOUT = 'RPC_TIMEOUT';
export const RPC_CANCELLED = 'RPC_CANCELLED';
export const APP_PROCESS_EXITED = 'APP_PROCESS_EXITED';
export const RPC_METHOD_NOT_FOUND = 'RPC_METHOD_NOT_FOUND';
export const RPC_HANDLER_ERROR = 'RPC_HANDLER_ERROR';
export const RPC_SERIALIZE_ERROR = 'RPC_SERIALIZE_ERROR';

const CANCEL_METHOD = '$/cancel';
const MAX_METHOD_LENGTH = 200;

export class RpcError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

export interface RpcErrorPayload {
  code: string;
  message: string;
  data?: unknown;
}

export type RpcMessage =
  | { $rpc: 1; kind: 'request'; id: number; method: string; params?: unknown }
  | { $rpc: 1; kind: 'response'; id: number; result?: unknown; error?: RpcErrorPayload }
  | { $rpc: 1; kind: 'notify'; method: string; params?: unknown };

/** 传输层：只负责收发消息与关闭通知，不理解协议 */
export interface RpcTransport {
  send(message: RpcMessage): void;
  onMessage(listener: (message: unknown) => void): () => void;
  onClose(listener: (reason: string) => void): () => void;
}

export interface RpcRequestOptions {
  /** 毫秒；省略时取通道默认值；0 表示不超时 */
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface RpcHandlerContext {
  id: number;
  method: string;
  signal: AbortSignal;
}

export type RpcRequestHandler = (params: any, ctx: RpcHandlerContext) => unknown;
export type RpcNotifyHandler = (params: any) => void;

export interface RpcChannelOptions {
  /** 请求的默认超时（毫秒），默认 30000；0 表示不超时 */
  defaultTimeoutMs?: number;
  /** 协议层问题（畸形消息、通知处理异常）的日志出口 */
  log?: (level: 'warn' | 'error', message: string) => void;
}

interface Pending {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: RpcError) => void;
  timer?: NodeJS.Timeout;
  cleanupAbort?: () => void;
}

export class RpcChannel {
  private nextId = 1;
  private readonly pending = new Map<number, Pending>();
  private readonly incoming = new Map<number, AbortController>();
  private readonly requestHandlers = new Map<string, RpcRequestHandler>();
  private readonly notifyHandlers = new Map<string, RpcNotifyHandler>();
  private readonly detach: Array<() => void> = [];
  private closedReason: string | null = null;
  private readonly defaultTimeoutMs: number;
  private readonly log: NonNullable<RpcChannelOptions['log']>;

  constructor(
    private readonly transport: RpcTransport,
    options: RpcChannelOptions = {},
  ) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 30_000;
    this.log = options.log ?? (() => undefined);
    this.detach.push(transport.onMessage(message => this.handleMessage(message)));
    this.detach.push(transport.onClose(reason => this.close(reason)));
  }

  get closed(): boolean {
    return this.closedReason !== null;
  }

  /** 挂起的出站请求数（测试与诊断用） */
  pendingCount(): number {
    return this.pending.size;
  }

  /** 正在处理的入站请求数（测试与诊断用） */
  inFlightCount(): number {
    return this.incoming.size;
  }

  onRequest(method: string, handler: RpcRequestHandler): void {
    this.requestHandlers.set(method, handler);
  }

  onNotify(method: string, handler: RpcNotifyHandler): void {
    this.notifyHandlers.set(method, handler);
  }

  request<T = unknown>(method: string, params?: unknown, options: RpcRequestOptions = {}): Promise<T> {
    if (this.closedReason !== null) {
      return Promise.reject(this.exitedError());
    }
    if (options.signal?.aborted) {
      return Promise.reject(new RpcError(RPC_CANCELLED, `RPC ${method} cancelled`));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: Pending = { method, resolve: resolve as (v: unknown) => void, reject };
      this.pending.set(id, entry);

      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          if (!this.pending.has(id)) return;
          this.settle(id);
          this.trySendCancel(id);
          reject(new RpcError(RPC_TIMEOUT, `RPC ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }

      if (options.signal) {
        const signal = options.signal;
        const onAbort = () => {
          if (!this.pending.has(id)) return;
          this.settle(id);
          this.trySendCancel(id);
          reject(new RpcError(RPC_CANCELLED, `RPC ${method} cancelled`));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        entry.cleanupAbort = () => signal.removeEventListener('abort', onAbort);
      }

      try {
        this.transport.send({ $rpc: 1, kind: 'request', id, method, params });
      } catch (err: any) {
        this.settle(id);
        if (isCloneError(err)) {
          reject(new RpcError(RPC_SERIALIZE_ERROR, `RPC ${method} params cannot be serialized: ${err.message}`));
        } else {
          reject(this.exitedError(err?.message));
          this.close(`send failed: ${err?.message ?? err}`);
        }
      }
    });
  }

  notify(method: string, params?: unknown): void {
    if (this.closedReason !== null) return;
    try {
      this.transport.send({ $rpc: 1, kind: 'notify', method, params });
    } catch (err: any) {
      if (!isCloneError(err)) this.close(`send failed: ${err?.message ?? err}`);
      else this.log('warn', `RPC notify ${method} params cannot be serialized: ${err.message}`);
    }
  }

  /** 关闭通道：挂起请求以 APP_PROCESS_EXITED 失败，入站处理收到中止信号。可重复调用。 */
  close(reason = 'closed'): void {
    if (this.closedReason !== null) return;
    this.closedReason = reason;
    for (const off of this.detach.splice(0)) {
      try {
        off();
      } catch {
        /* ignore */
      }
    }
    for (const [id, entry] of [...this.pending]) {
      this.settle(id);
      entry.reject(this.exitedError());
    }
    for (const controller of this.incoming.values()) controller.abort();
    this.incoming.clear();
  }

  // ── internals ──

  private exitedError(detail?: string): RpcError {
    const reason = this.closedReason ?? detail ?? 'closed';
    return new RpcError(APP_PROCESS_EXITED, `App process channel closed: ${reason}`);
  }

  private settle(id: number): Pending | undefined {
    const entry = this.pending.get(id);
    if (!entry) return undefined;
    this.pending.delete(id);
    if (entry.timer) clearTimeout(entry.timer);
    entry.cleanupAbort?.();
    return entry;
  }

  private trySendCancel(id: number): void {
    if (this.closedReason !== null) return;
    try {
      this.transport.send({ $rpc: 1, kind: 'notify', method: CANCEL_METHOD, params: { id } });
    } catch {
      /* 对端已不可达：无需取消 */
    }
  }

  private handleMessage(raw: unknown): void {
    if (this.closedReason !== null) return;
    if (!raw || typeof raw !== 'object' || (raw as any).$rpc !== 1) return;
    const message = raw as Record<string, unknown>;
    switch (message.kind) {
      case 'response':
        this.handleResponse(message);
        return;
      case 'request':
        this.handleRequest(message);
        return;
      case 'notify':
        this.handleNotify(message);
        return;
      default:
        this.log('warn', `RPC message with unknown kind ignored: ${String(message.kind)}`);
    }
  }

  private handleResponse(message: Record<string, unknown>): void {
    const id = message.id;
    if (!Number.isSafeInteger(id)) {
      this.log('warn', 'RPC response without a valid id ignored');
      return;
    }
    const entry = this.settle(id as number);
    if (!entry) return; // 已超时或已取消：迟到的回复丢弃
    const error = message.error as RpcErrorPayload | undefined;
    if (error) {
      entry.reject(new RpcError(
        typeof error.code === 'string' ? error.code : RPC_HANDLER_ERROR,
        typeof error.message === 'string' ? error.message : 'RPC handler failed',
        error.data,
      ));
    } else {
      entry.resolve(message.result);
    }
  }

  private handleRequest(message: Record<string, unknown>): void {
    const id = message.id;
    const method = message.method;
    if (!Number.isSafeInteger(id) || typeof method !== 'string' || method.length === 0 || method.length > MAX_METHOD_LENGTH) {
      this.log('warn', 'Malformed RPC request ignored');
      return;
    }
    const handler = this.requestHandlers.get(method);
    if (!handler) {
      this.reply(id as number, method, undefined, {
        code: RPC_METHOD_NOT_FOUND,
        message: `RPC method not found: ${method}`,
      });
      return;
    }
    if (this.incoming.has(id as number)) {
      this.log('warn', `Duplicate RPC request id ${String(id)} ignored`);
      return;
    }
    const controller = new AbortController();
    this.incoming.set(id as number, controller);
    Promise.resolve()
      .then(() => handler(message.params, { id: id as number, method, signal: controller.signal }))
      .then(
        result => this.finishIncoming(id as number, method, controller, result, undefined),
        err => this.finishIncoming(id as number, method, controller, undefined, toErrorPayload(err)),
      );
  }

  private finishIncoming(
    id: number,
    method: string,
    controller: AbortController,
    result: unknown,
    error: RpcErrorPayload | undefined,
  ): void {
    if (this.incoming.get(id) !== controller) return; // 通道已关闭
    this.incoming.delete(id);
    if (controller.signal.aborted) return; // 已被取消：请求方已失败，不再回复
    this.reply(id, method, result, error);
  }

  private reply(id: number, method: string, result: unknown, error: RpcErrorPayload | undefined): void {
    if (this.closedReason !== null) return;
    const message: RpcMessage = error
      ? { $rpc: 1, kind: 'response', id, error }
      : { $rpc: 1, kind: 'response', id, result };
    try {
      this.transport.send(message);
    } catch (err: any) {
      if (isCloneError(err)) {
        this.reply(id, method, undefined, {
          code: RPC_SERIALIZE_ERROR,
          message: `RPC ${method} result cannot be serialized: ${err.message}`,
        });
      } else {
        this.close(`send failed: ${err?.message ?? err}`);
      }
    }
  }

  private handleNotify(message: Record<string, unknown>): void {
    const method = message.method;
    if (typeof method !== 'string') return;
    if (method === CANCEL_METHOD) {
      const id = (message.params as any)?.id;
      if (Number.isSafeInteger(id)) this.incoming.get(id)?.abort();
      return;
    }
    const handler = this.notifyHandlers.get(method);
    if (!handler) return;
    try {
      handler(message.params);
    } catch (err: any) {
      this.log('error', `RPC notify handler ${method} failed: ${err?.message ?? err}`);
    }
  }
}

function toErrorPayload(err: unknown): RpcErrorPayload {
  const e = err as { code?: unknown; message?: unknown; data?: unknown } | undefined;
  const code = typeof e?.code === 'string' && /^[A-Z][A-Z0-9_]{1,63}$/.test(e.code) ? e.code : RPC_HANDLER_ERROR;
  const message = typeof e?.message === 'string' ? e.message : String(err);
  const payload: RpcErrorPayload = { code, message };
  if (e?.data !== undefined) payload.data = e.data;
  return payload;
}

function isCloneError(err: any): boolean {
  return err?.name === 'DataCloneError' || /could not be cloned/i.test(String(err?.message ?? ''));
}

// ── transports ──

/** 父进程侧：包装 fork 出的子进程（须 serialization: 'advanced'） */
export function fromChildProcess(child: ChildProcess): RpcTransport {
  return {
    send(message) {
      if (!child.connected) throw new Error('IPC channel is not connected');
      child.send(message);
    },
    onMessage(listener) {
      child.on('message', listener);
      return () => child.off('message', listener);
    },
    onClose(listener) {
      const onExit = (code: number | null, signal: NodeJS.Signals | null) =>
        listener(`exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      const onDisconnect = () => listener('disconnected');
      child.on('exit', onExit);
      child.on('disconnect', onDisconnect);
      return () => {
        child.off('exit', onExit);
        child.off('disconnect', onDisconnect);
      };
    },
  };
}

/** 子进程侧：包装当前进程与父进程之间的 IPC 通道 */
export function fromParentProcess(proc: NodeJS.Process = process): RpcTransport {
  return {
    send(message) {
      if (!proc.send || !proc.connected) throw new Error('IPC channel is not connected');
      proc.send(message);
    },
    onMessage(listener) {
      proc.on('message', listener);
      return () => proc.off('message', listener);
    },
    onClose(listener) {
      const onDisconnect = () => listener('parent disconnected');
      proc.on('disconnect', onDisconnect);
      return () => proc.off('disconnect', onDisconnect);
    },
  };
}

/**
 * 内存管道（测试用）：两端异步投递，消息经 v8 序列化往返，与 advanced IPC 的类型行为一致。
 * close() 模拟对端退出：两端都收到关闭通知。
 */
export function createMemoryTransportPair(): { a: RpcTransport; b: RpcTransport; close: (reason?: string) => void } {
  type Side = { messages: Set<(m: unknown) => void>; closes: Set<(r: string) => void> };
  const sides: [Side, Side] = [
    { messages: new Set(), closes: new Set() },
    { messages: new Set(), closes: new Set() },
  ];
  let closed = false;
  const make = (self: Side, peer: Side): RpcTransport => ({
    send(message) {
      if (closed) throw new Error('IPC channel is not connected');
      const bytes = v8.serialize(message);
      setImmediate(() => {
        if (closed) return;
        const copy = v8.deserialize(bytes);
        for (const l of [...peer.messages]) l(copy);
      });
    },
    onMessage(listener) {
      self.messages.add(listener);
      return () => self.messages.delete(listener);
    },
    onClose(listener) {
      self.closes.add(listener);
      return () => self.closes.delete(listener);
    },
  });
  return {
    a: make(sides[0], sides[1]),
    b: make(sides[1], sides[0]),
    close(reason = 'peer exited') {
      if (closed) return;
      closed = true;
      for (const side of sides) for (const l of [...side.closes]) l(reason);
    },
  };
}
