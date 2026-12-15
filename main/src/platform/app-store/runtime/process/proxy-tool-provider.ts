/**
 * ProxyToolProvider —— 父进程中代表子进程里的一个 ToolProvider（MC09）。
 *
 * toolIds、tokenLimits、getCatalog 取自 ready 握手（同步可用）；createTools 与工具执行走 RPC。
 * 子进程中的工具实例按句柄保存，空闲 5 分钟过期；ToolBridge 缓存的实例更久或子进程重启后，
 * 执行时遇到 TOOL_HANDLE_EXPIRED 会按同一上下文重新创建一次再执行。
 */
import type {
  ToolCatalogEntry,
  ToolContext,
  ToolInstance,
  ToolProvider,
} from '../../../../agent/tool-bridge/tool-provider.interface';
import { HostCallbackRegistry } from './host-services';
import {
  CHILD_METHODS,
  RpcLike,
  TOOL_HANDLE_EXPIRED,
  ToolContextSnapshot,
  ToolInstanceDescriptor,
  ToolProviderDescriptor,
  decodeRemoteError,
} from './protocol';

export interface ProxyToolProviderOptions {
  /** 单次 createTools 的超时，默认 30 秒 */
  createTimeoutMs?: number;
  /** 单次工具执行的超时，默认 10 分钟；0 表示不超时（仍受中止信号与子进程退出约束） */
  executeTimeoutMs?: number;
}

export class ProxyToolProvider implements ToolProvider {
  readonly toolIds: string[];
  readonly tokenLimits?: Record<string, number>;
  private readonly catalog: ToolCatalogEntry[];
  private readonly createTimeoutMs: number;
  private readonly executeTimeoutMs: number;

  constructor(
    private readonly rpc: RpcLike,
    private readonly descriptor: ToolProviderDescriptor,
    private readonly registry: HostCallbackRegistry,
    options: ProxyToolProviderOptions = {},
  ) {
    this.toolIds = [...descriptor.toolIds];
    this.tokenLimits = descriptor.tokenLimits ? { ...descriptor.tokenLimits } : undefined;
    this.catalog = descriptor.catalog.map(e => ({ ...e }));
    this.createTimeoutMs = options.createTimeoutMs ?? 30_000;
    this.executeTimeoutMs = options.executeTimeoutMs ?? 10 * 60_000;
  }

  getCatalog(): ToolCatalogEntry[] {
    return this.catalog.map(e => ({ ...e }));
  }

  async createTools(ctx: ToolContext): Promise<ToolInstance[]> {
    const snapshot: ToolContextSnapshot = {
      principal: ctx.principal,
      userId: ctx.userId,
      agentKey: ctx.agentKey,
      userEmail: ctx.userEmail,
      appId: ctx.appId,
      connectionsHandle: ctx.connections ? this.registry.registerConnections(ctx.connections) : undefined,
    };
    const descriptors = await this.requestCreate(snapshot);
    return descriptors.map(d => this.toInstance(d, snapshot));
  }

  private async requestCreate(snapshot: ToolContextSnapshot): Promise<ToolInstanceDescriptor[]> {
    try {
      return await this.rpc.request<ToolInstanceDescriptor[]>(
        CHILD_METHODS.toolsCreate,
        { providerIndex: this.descriptor.index, ctx: snapshot },
        { timeoutMs: this.createTimeoutMs },
      );
    } catch (err) {
      throw decodeRemoteError(err);
    }
  }

  private toInstance(d: ToolInstanceDescriptor, snapshot: ToolContextSnapshot): ToolInstance {
    let handle = d.handle;
    const execute = async (toolCallId: string, params: unknown, signal?: unknown, onUpdate?: unknown) => {
      const abortSignal = isAbortSignal(signal) ? signal : undefined;
      const execId = typeof onUpdate === 'function'
        ? this.registry.registerUpdate(onUpdate as (u: unknown) => void)
        : undefined;
      const run = (h: string) => this.rpc.request(
        CHILD_METHODS.toolsExecute,
        { handle: h, toolCallId, params, execId },
        { timeoutMs: this.executeTimeoutMs, signal: abortSignal },
      );
      try {
        try {
          return await run(handle);
        } catch (err: any) {
          if (err?.code !== TOOL_HANDLE_EXPIRED) throw err;
          const fresh = (await this.requestCreate(snapshot).catch(() => [] as ToolInstanceDescriptor[]))
            .find(x => x.name === d.name);
          if (!fresh) throw err;
          handle = fresh.handle;
          return await run(handle);
        }
      } catch (err) {
        // 还原为与同进程相同的错误形态，交给 ToolBridge 的 classifyError 分类
        throw decodeRemoteError(err);
      } finally {
        if (execId) this.registry.releaseUpdate(execId);
      }
    };
    const instance: ToolInstance = {
      name: d.name,
      description: d.description,
      parameters: d.parameters,
      execute,
    };
    if (d.label !== undefined) instance.label = d.label;
    if (d.confirm !== undefined) instance.confirm = d.confirm;
    return instance;
  }
}

function isAbortSignal(value: unknown): value is AbortSignal {
  return !!value && typeof value === 'object'
    && typeof (value as AbortSignal).aborted === 'boolean'
    && typeof (value as AbortSignal).addEventListener === 'function';
}
