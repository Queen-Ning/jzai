/**
 * ChildAppHost —— 子进程中承载一个应用后端：处理父进程的 init、activate、tools.*、
 * controller.invoke、deactivate 与 licenseChange。
 *
 * 与传输无关：生产中由 app-host-entry.ts 接到 IPC 上；单元测试可接到内存管道上。
 * 加载应用模块的规则与 DynamicModuleLoader.load 相同（按 manifest 的 module 名取导出，
 * 调用静态 forApp(ctx)）。
 */
import type { Pool } from 'pg';
import type { ToolContext, ToolInstance, ToolProvider } from '../../../../../agent/tool-bridge/tool-provider.interface';
import type { RpcChannel } from '../rpc-channel';
import { ChildAppContext, buildConnectionClient, callHost } from './child-app-context';
import {
  APP_NOT_INITIALIZED,
  CHILD_METHODS,
  ControllerInvokeParams,
  HOST_METHODS,
  InitParams,
  ReadyResult,
  TOOL_HANDLE_EXPIRED,
  ToolInstanceDescriptor,
  ToolsCreateParams,
  ToolsExecuteParams,
  encodeAppError,
  normalizeLicenseSnapshot,
  toTransferable,
} from '../protocol';

/** 工具实例句柄的空闲保留时间；每次执行刷新 */
export const TOOL_HANDLE_TTL_MS = 5 * 60_000;
const SWEEP_INTERVAL_MS = 60_000;

export interface ChildAppHostOptions {
  /** 按连接参数建连接池；省略时用 pg.Pool */
  createPool?: (db: NonNullable<InitParams['db']>) => Pool;
  /** 取 pi-ai 模块，注入 ToolContext.piAi（应用用它的 Type 定义工具参数）；省略时为 undefined */
  loadPiAi?: () => Promise<unknown>;
  /** deactivate 回复发出后调用（入口在此退出进程） */
  onShutdown?: () => void;
  now?: () => number;
}

interface HandleEntry {
  instance: ToolInstance;
  expiresAt: number;
}

type ModuleRef = {
  toolProviders?: ToolProvider[];
  controllers?: Record<string, any>;
  onActivate?: () => unknown;
  onDeactivate?: (reason: string) => unknown;
  onLicenseChange?: (state: unknown) => unknown;
};

export class ChildAppHost {
  private init?: InitParams;
  private ctx?: ChildAppContext;
  private pool?: Pool;
  private moduleRef?: ModuleRef;
  private piAi?: unknown;
  private nextHandle = 1;
  private readonly handles = new Map<string, HandleEntry>();
  private sweeper?: NodeJS.Timeout;
  private readonly now: () => number;

  constructor(
    private readonly rpc: RpcChannel,
    private readonly options: ChildAppHostOptions = {},
  ) {
    this.now = options.now ?? Date.now;
    rpc.onRequest(CHILD_METHODS.init, params => this.handleInit(params as InitParams));
    rpc.onRequest(CHILD_METHODS.activate, () => this.handleActivate());
    rpc.onRequest(CHILD_METHODS.toolsCreate, params => this.handleToolsCreate(params as ToolsCreateParams));
    rpc.onRequest(CHILD_METHODS.toolsExecute, (params, c) => this.handleToolsExecute(params as ToolsExecuteParams, c.signal));
    rpc.onRequest(CHILD_METHODS.controllerInvoke, params => this.handleControllerInvoke(params as ControllerInvokeParams));
    rpc.onRequest(CHILD_METHODS.deactivate, params => this.handleDeactivate(params as { reason?: string }));
    rpc.onNotify(CHILD_METHODS.licenseChange, params => this.handleLicenseChange(params));
    // MC16：插件的能力桥调用，交给应用经 ctx.platform.sandbox.onBridgeCall 注册的处理函数（错误带 name、status 传回）
    rpc.onRequest(CHILD_METHODS.sandboxBridge, async params => {
      try {
        const result = await this.requireReady().ctx.handleSandboxBridge(params);
        return toTransferable(result);
      } catch (err) {
        throw encodeAppError(err);
      }
    });
    rpc.onRequest(CHILD_METHODS.ping, () => ({
      ok: true,
      rssMb: Math.round(process.memoryUsage().rss / 1048576),
      uptimeSec: Math.round(process.uptime()),
    }));
  }

  /** 当前保留的工具实例句柄数（测试与诊断用） */
  handleCount(): number {
    return this.handles.size;
  }

  /** 清理过期句柄（定时调用；测试可直接调用） */
  sweepHandles(): void {
    const now = this.now();
    for (const [handle, entry] of this.handles) {
      if (entry.expiresAt <= now) this.handles.delete(handle);
    }
  }

  private requireReady(): { init: InitParams; ctx: ChildAppContext; moduleRef: ModuleRef } {
    if (!this.init || !this.ctx || !this.moduleRef) {
      throw Object.assign(new Error('App host is not initialized'), { code: APP_NOT_INITIALIZED });
    }
    return { init: this.init, ctx: this.ctx, moduleRef: this.moduleRef };
  }

  private async handleInit(init: InitParams): Promise<ReadyResult> {
    if (this.init) throw new Error('App host already initialized');
    if (!init || typeof init.appId !== 'string' || typeof init.entry !== 'string' || typeof init.moduleName !== 'string') {
      throw new Error('Invalid init params');
    }
    this.init = init;
    if (init.db) {
      const create = this.options.createPool ?? defaultCreatePool;
      this.pool = create(init.db);
    }
    this.ctx = new ChildAppContext(init, this.rpc, this.pool);

    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const mod = require(init.entry);
    const defaultExport = mod.default ?? mod;
    const ModClass = mod[init.moduleName] ?? (defaultExport?.name === init.moduleName ? defaultExport : undefined);
    if (typeof ModClass?.forApp !== 'function') {
      throw new Error(`Backend export ${init.moduleName} must provide static forApp(ctx)`);
    }
    try {
      this.moduleRef = (await ModClass.forApp(this.ctx)) ?? {};
    } catch (err) {
      throw encodeAppError(err);
    }

    this.sweeper = setInterval(() => this.sweepHandles(), SWEEP_INTERVAL_MS);
    this.sweeper.unref?.();

    const providers = this.moduleRef!.toolProviders ?? [];
    const controllers: Record<string, string[]> = {};
    for (const [className, instance] of Object.entries(this.moduleRef!.controllers ?? {})) {
      controllers[className] = listMethods(instance);
    }
    return {
      toolProviders: providers.map((p, index) => ({
        index,
        toolIds: [...(p.toolIds ?? [])],
        tokenLimits: p.tokenLimits ? { ...p.tokenLimits } : undefined,
        catalog: toTransferable(p.getCatalog?.() ?? []),
      })),
      controllers,
      hooks: {
        onActivate: typeof this.moduleRef!.onActivate === 'function',
        onDeactivate: typeof this.moduleRef!.onDeactivate === 'function',
        onLicenseChange: typeof this.moduleRef!.onLicenseChange === 'function',
      },
    };
  }

  private async handleActivate(): Promise<{ ok: true }> {
    const { moduleRef } = this.requireReady();
    if (typeof moduleRef.onActivate === 'function') {
      try {
        await moduleRef.onActivate.call(moduleRef);
      } catch (err) {
        throw encodeAppError(err);
      }
    }
    return { ok: true };
  }

  private async handleToolsCreate(params: ToolsCreateParams): Promise<ToolInstanceDescriptor[]> {
    const { moduleRef } = this.requireReady();
    const provider = (moduleRef.toolProviders ?? [])[params?.providerIndex];
    if (!provider) throw new Error(`Unknown tool provider index: ${String(params?.providerIndex)}`);
    if (this.piAi === undefined && this.options.loadPiAi) this.piAi = await this.options.loadPiAi();

    const snapshot = params.ctx ?? {};
    const toolCtx: ToolContext = {
      principal: snapshot.principal,
      userId: snapshot.userId,
      agentKey: snapshot.agentKey,
      userEmail: snapshot.userEmail,
      appId: snapshot.appId,
      piAi: this.piAi,
      connections: snapshot.connectionsHandle
        ? buildConnectionClient(this.rpc, HOST_METHODS.toolCtxConnections, { handle: snapshot.connectionsHandle })
        : undefined,
    };
    let instances: ToolInstance[];
    try {
      instances = await provider.createTools(toolCtx);
    } catch (err) {
      throw encodeAppError(err);
    }
    const expiresAt = this.now() + TOOL_HANDLE_TTL_MS;
    return (instances ?? []).map(instance => {
      const handle = `t${this.nextHandle++}`;
      this.handles.set(handle, { instance, expiresAt });
      return {
        handle,
        name: instance.name,
        label: instance.label,
        description: instance.description,
        // 参数模式只需 JSON 形态（TypeBox 的 symbol 元数据跨进程不保留，pi-ai 按 JSON Schema 校验）
        parameters: instance.parameters === undefined ? undefined : JSON.parse(JSON.stringify(instance.parameters)),
        confirm: instance.confirm,
      };
    });
  }

  private async handleToolsExecute(params: ToolsExecuteParams, signal: AbortSignal): Promise<unknown> {
    this.requireReady();
    const entry = this.handles.get(params?.handle);
    if (!entry || entry.expiresAt <= this.now()) {
      this.handles.delete(params?.handle);
      throw Object.assign(new Error(`Tool instance handle expired: ${String(params?.handle)}`), { code: TOOL_HANDLE_EXPIRED });
    }
    entry.expiresAt = this.now() + TOOL_HANDLE_TTL_MS;
    const onUpdate = params.execId
      ? (update: unknown) => this.rpc.notify(HOST_METHODS.toolsUpdate, { execId: params.execId, update: toTransferable(update) })
      : undefined;
    try {
      const result = await entry.instance.execute(params.toolCallId, params.params, signal, onUpdate);
      return toTransferable(result);
    } catch (err) {
      throw encodeAppError(err);
    }
  }

  private async handleControllerInvoke(params: ControllerInvokeParams): Promise<unknown> {
    const { moduleRef } = this.requireReady();
    const instance = moduleRef.controllers?.[params?.className];
    const fn = instance?.[params?.method];
    if (!instance || typeof fn !== 'function' || !listMethods(instance).includes(params.method)) {
      throw new Error(`Controller ${String(params?.className)}.${String(params?.method)} not available`);
    }
    const snap = params.invocation;
    const requestId = snap.requestId;
    const invocation = Object.freeze({
      appId: snap.appId,
      requestId,
      principal: snap.principal,
      userId: snap.userId,
      roleIds: snap.roleIds ?? [],
      permissions: snap.permissions ?? [],
      license: Object.freeze(snap.license ? normalizeLicenseSnapshot(snap.license) : this.ctx!.license.getState()),
      tools: Object.freeze({
        call: (name: string, toolParams: unknown) =>
          callHost(this.rpc, HOST_METHODS.invocationToolsCall, { requestId, name, params: toolParams }, 0),
      }),
      connections: buildConnectionClient(this.rpc, HOST_METHODS.invocationConnections, { requestId }),
    });
    try {
      const result = await fn.call(instance, params.body ?? {}, invocation);
      return normalizeHttpResult(result);
    } catch (err) {
      throw encodeAppError(err);
    }
  }

  private async handleDeactivate(params: { reason?: string }): Promise<{ ok: true }> {
    const reason = params?.reason ?? 'shutdown';
    try {
      const hook = this.moduleRef?.onDeactivate;
      if (typeof hook === 'function') {
        try {
          await hook.call(this.moduleRef, reason);
        } catch (err: any) {
          this.ctx?.logger.error(`onDeactivate(${reason}) failed: ${err?.message ?? err}`);
        }
      }
      if (this.sweeper) clearInterval(this.sweeper);
      this.handles.clear();
      if (this.pool) await this.pool.end().catch(() => undefined);
      this.pool = undefined;
      return { ok: true };
    } finally {
      if (this.options.onShutdown) setImmediate(this.options.onShutdown);
    }
  }

  /** MC11：先更新 ctx.license，再以状态字符串（'valid' | 'readonly'）调用应用钩子 */
  private handleLicenseChange(payload: unknown): void {
    const snapshot = normalizeLicenseSnapshot(payload);
    this.ctx?.setLicense(snapshot);
    const hook = this.moduleRef?.onLicenseChange;
    if (typeof hook !== 'function') return;
    Promise.resolve()
      .then(() => hook.call(this.moduleRef, snapshot.state))
      .catch((err: any) => this.ctx?.logger.error(`onLicenseChange failed: ${err?.message ?? err}`));
  }
}

function defaultCreatePool(db: NonNullable<InitParams['db']>): Pool {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const { Pool: PgPool } = require('pg') as typeof import('pg');
  return new PgPool({ host: db.host, port: db.port, database: db.database, user: db.user, password: db.password, max: db.max });
}

/** 实例自身与原型链上的方法名（不含 constructor 与 Object.prototype 上的成员） */
export function listMethods(instance: unknown): string[] {
  const out = new Set<string>();
  let proto: any = instance;
  while (proto && proto !== Object.prototype) {
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor' || name.startsWith('__')) continue;
      const desc = Object.getOwnPropertyDescriptor(proto, name);
      if (desc && typeof desc.value === 'function') out.add(name);
    }
    proto = Object.getPrototypeOf(proto);
  }
  return [...out].sort();
}

/**
 * 控制器返回值按 HTTP 响应的形态传回：同进程时 Nest 对对象做 JSON 序列化、对字符串原样发送，
 * 因此对象先做一次 JSON 往返（去掉 toJSON、类原型等差异），字符串、数字、布尔、undefined、null 原样。
 */
export function normalizeHttpResult(result: unknown): unknown {
  if (result === undefined || result === null) return result;
  if (typeof result !== 'object') return result;
  const json = JSON.stringify(result);
  return json === undefined ? undefined : JSON.parse(json);
}
