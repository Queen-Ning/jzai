/**
 * ChildAppContext —— 子进程中交给应用 `forApp(ctx)` 的上下文，公开接口与 AppContext 相同。
 *
 * 本地执行：query、transaction（子进程持有本应用角色的连接池）、workspace、config。
 * 经 RPC 回父进程：logger（通知）、llm.call、tools.call、connections、platform。
 * 错误文案与 AppContext 保持一致，便于同进程与独立进程的契约测试逐项比对。
 */
import * as fs from 'fs';
import * as path from 'path';
import type { Pool, PoolClient } from 'pg';
import type { LlmCallOptions, LlmResult } from '../../app-context';
import type { AppConnectionClient } from '../../../../../agent/tool-bridge/tool-provider.interface';
import type { AppInboxClient } from '../../../../inbox/inbox.types';
import type { RpcChannel } from '../rpc-channel';
import {
  AppLicenseSnapshot,
  CONNECTION_METHODS,
  HOST_METHODS,
  InitParams,
  SANDBOX_BRIDGE_METHOD_PATH,
  VALID_LICENSE,
  decodeRemoteError,
  normalizeLicenseSnapshot,
} from '../protocol';
import { userAppDir } from '../../user-app-dir';

/** 回调父进程；失败时把错误还原成与同进程相同的形态（name、status、getResponse 等），供应用代码判断 */
export function callHost<T = unknown>(
  rpc: RpcChannel,
  method: string,
  params: unknown,
  timeoutMs: number,
): Promise<T> {
  return rpc.request<T>(method, params, { timeoutMs }).catch(err => {
    throw decodeRemoteError(err);
  });
}

/** LLM 调用可能很长；同进程版本没有超时，这里给一个宽松上限防止挂起泄漏 */
const LLM_TIMEOUT_MS = 10 * 60_000;
const HOST_CALL_TIMEOUT_MS = 5 * 60_000;

export class ChildAppContext {
  readonly appId: string;
  readonly userId: string | undefined = undefined;
  readonly logger: { log(msg: string): void; warn(msg: string): void; error(msg: string): void };

  private readonly platformFacade: Record<string, unknown> | undefined;
  private readonly connectionClient: AppConnectionClient | undefined;
  /** MC07：父进程提供 ctx.inbox 时为经 RPC 的客户端，否则为 undefined */
  private readonly inboxClient: AppInboxClient | undefined;
  /** MC11：当前授权状态；init 给初值，licenseChange 通知更新 */
  private licenseState: AppLicenseSnapshot;
  /** MC16：ctx.platform.sandbox.onBridgeCall 注册的处理函数（父进程经 sandbox.bridgeCall 回调） */
  private sandboxBridgeHandler: ((call: unknown) => unknown) | undefined;

  constructor(
    private readonly init: InitParams,
    private readonly rpc: RpcChannel,
    private readonly pool: Pool | undefined,
  ) {
    this.appId = init.appId;
    const write = (level: 'log' | 'warn' | 'error', message: string) =>
      this.rpc.notify(HOST_METHODS.log, { level, message: String(message) });
    this.logger = {
      log: m => write('log', m),
      warn: m => write('warn', m),
      error: m => write('error', m),
    };
    this.platformFacade = buildPlatformFacade(rpc, init.platformMethods, handler => { this.sandboxBridgeHandler = handler; });
    this.connectionClient = init.hasConnections
      ? buildConnectionClient(rpc, HOST_METHODS.connections, {})
      : undefined;
    this.licenseState = init.license ? normalizeLicenseSnapshot(init.license) : { ...VALID_LICENSE };
    this.inboxClient = init.hasInbox
      ? Object.freeze({
          sendMessage: (input: unknown) =>
            callHost(this.rpc, `${HOST_METHODS.inbox}.sendMessage`, { input }, HOST_CALL_TIMEOUT_MS),
          upsertTask: (input: unknown) =>
            callHost(this.rpc, `${HOST_METHODS.inbox}.upsertTask`, { input }, HOST_CALL_TIMEOUT_MS),
        }) as AppInboxClient
      : undefined;
  }

  /** 与 AppContext.inbox 相同：未声明 inbox:publish 或主台没有消息与待办中心时为 undefined */
  get inbox(): AppInboxClient | undefined {
    return this.inboxClient;
  }

  /** 与 AppContext.license 相同：`getState()` 返回当前授权状态的副本 */
  readonly license = {
    getState: (): AppLicenseSnapshot => ({ ...this.licenseState }),
  };

  /** 子进程宿主在收到 licenseChange 通知时调用 */
  setLicense(snapshot: AppLicenseSnapshot): void {
    this.licenseState = { ...snapshot };
  }

  /** MC16：子进程宿主在收到 sandbox.bridgeCall 时调用 */
  async handleSandboxBridge(call: unknown): Promise<unknown> {
    const handler = this.sandboxBridgeHandler;
    if (!handler) {
      throw Object.assign(new Error('The app has not registered a sandbox bridge handler'), { code: 'PLUGIN_BRIDGE_UNAVAILABLE' });
    }
    return handler(call);
  }

  get config(): Record<string, unknown> {
    return this.init.config ?? {};
  }

  async query(sql: string, params?: unknown[]) {
    return this.requirePool().query(sql, params as any[]);
  }

  /** 与 AppPoolService.transaction 相同：BEGIN、fn、COMMIT；出错 ROLLBACK 后抛出 */
  async transaction<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.requirePool().connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  readonly llm = {
    call: (opts: LlmCallOptions): Promise<LlmResult> =>
      callHost<LlmResult>(this.rpc, HOST_METHODS.llmCall, opts, LLM_TIMEOUT_MS),
  };

  /** 白名单先在子进程检查一次（文案同 AppContext），父进程执行时再检查 */
  readonly tools = {
    call: async (name: string, params: unknown): Promise<unknown> => {
      if (!(this.init.usesPlatformTools ?? []).includes(name)) {
        throw new Error(
          `Platform tool "${name}" is not declared in manifest.usesPlatformTools (app ${this.appId})`,
        );
      }
      this.logger.log(`tools.call ${name}`);
      return callHost(this.rpc, HOST_METHODS.toolsCall, { name, params }, HOST_CALL_TIMEOUT_MS);
    },
  };

  get connections(): AppConnectionClient {
    if (!this.connectionClient) throw new Error('Connection binding service not available');
    return this.connectionClient;
  }

  get platform(): any {
    return this.platformFacade;
  }

  readonly workspace = {
    getAppDir: (): string => {
      if (!this.init.workspaceRoot) throw new Error('Workspace service not available');
      return path.join(this.init.workspaceRoot, 'app-store', this.init.shortName ?? this.appId);
    },
    /** 用户的应用目录（与 AppContext 同一规则，工作区根由握手给出；企业套件 49 T-F-01） */
    getUserAppDir: (userId: string): string => {
      if (!this.init.workspaceRoot) throw new Error('Workspace service not available');
      return userAppDir(this.init.workspaceRoot, this.appId, this.init.shortName ?? this.appId, userId);
    },
    readFile: async (p: string): Promise<Buffer> => fs.promises.readFile(this.resolveInAppDir(p)),
    writeFile: async (p: string, data: Buffer): Promise<void> => {
      const target = this.resolveInAppDir(p);
      await fs.promises.mkdir(path.dirname(target), { recursive: true });
      await fs.promises.writeFile(target, data);
    },
  };

  private requirePool(): Pool {
    if (!this.pool) throw new Error(`No connection pool for app ${this.appId}`);
    return this.pool;
  }

  private resolveInAppDir(p: string): string {
    const base = path.resolve(this.workspace.getAppDir());
    const resolved = path.resolve(base, p);
    if (resolved !== base && !resolved.startsWith(base + path.sep)) {
      throw new Error(`Path escapes app dir: ${p}`);
    }
    return resolved;
  }
}

/**
 * 按方法路径构造门面代理；没有方法时返回 undefined（与非首方包的 ctx.platform 一致）。
 * MC16：sandbox.onBridgeCall 的处理函数不能经 RPC 传递——保存在子进程（onSandboxBridge），只告诉父进程是否已注册。
 */
export function buildPlatformFacade(
  rpc: RpcChannel,
  methods: readonly string[],
  onSandboxBridge?: (handler: ((call: unknown) => unknown) | undefined) => void,
): Record<string, unknown> | undefined {
  if (!methods || methods.length === 0) return undefined;
  const facade: Record<string, any> = {};
  for (const methodPath of methods) {
    const call = methodPath === SANDBOX_BRIDGE_METHOD_PATH
      ? (handler?: unknown) => {
          const fn = typeof handler === 'function' ? (handler as (call: unknown) => unknown) : undefined;
          onSandboxBridge?.(fn);
          return callHost(rpc, HOST_METHODS.platformCall, { path: methodPath, args: [!!fn] }, 0);
        }
      : (...args: unknown[]) => callHost(rpc, HOST_METHODS.platformCall, { path: methodPath, args }, 0);
    const [head, tail] = methodPath.split('.');
    if (tail) {
      facade[head] = facade[head] ?? {};
      facade[head][tail] = call;
    } else {
      facade[head] = call;
    }
  }
  return facade;
}

/** 连接客户端代理：`${prefix}.${method}`，extra 中的句柄随每次调用带回父进程 */
export function buildConnectionClient(
  rpc: RpcChannel,
  prefix: string,
  extra: Record<string, unknown>,
): AppConnectionClient {
  const call = (method: (typeof CONNECTION_METHODS)[number], args: Record<string, unknown>) =>
    callHost(rpc, `${prefix}.${method}`, { ...extra, ...args }, HOST_CALL_TIMEOUT_MS);
  return Object.freeze({
    listBindings: () => call('listBindings', {}) as Promise<unknown[]>,
    describe: (bindingId: string) => call('describe', { bindingId }),
    invoke: (bindingId: string, params: unknown) => call('invoke', { bindingId, params }),
  });
}
