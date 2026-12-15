/**
 * AppProcessHost —— 一个独立进程应用后端的监管（MC09、T-P-14）。
 *
 * 拉起：forkAppHost → RpcChannel → registerHostServices → init 握手，得到 ProxyModuleRef。
 * 心跳：每 heartbeatSec 秒 ping 一次，连续两次无回应视为挂死，强制结束后按崩溃处理。
 * 崩溃：置降级（invoke 503、工具 APP_SERVICE_UNHEALTHY），按 1、2、4…30 秒退避重启，
 *       重启后重新 init 并执行 onActivate；稳定运行 60 秒后重启计数清零；达到上限保持降级。
 * 停止：发 deactivate(reason)，最多等 shutdownGraceSec；仍未退出则 SIGTERM，5 秒后 SIGKILL。
 *
 * ProxyModuleRef 经可切换的通道（SwitchableRpc）访问子进程，重启后自动指向新进程，
 * 已注册到 ToolBridge 的代理工具不需要重新注册。
 */
import type { ChildProcess } from 'child_process';
import * as readline from 'readline';
import { APP_PROCESS_EXITED, RpcChannel, RpcError, fromChildProcess } from './rpc-channel';
import { HostCallbackRegistry, HostContext, registerHostServices } from './host-services';
import { APP_SERVICE_UNHEALTHY, ProxyModuleRef, createProxyModuleRef } from './proxy-module-ref';
import { AppLicenseSnapshot, CHILD_METHODS, InitParams, ReadyResult, RpcLike } from './protocol';
import { ForkAppHostOptions, forkAppHost } from './child-launch';
import { DEFAULT_MAX_RESTARTS, canRestart, restartBackoffMs } from '../supervision';

export interface ProcessLimits {
  memoryMb?: number;
  shutdownGraceSec?: number;
  heartbeatSec?: number;
  maxRestarts?: number;
}

export interface AppProcessSpec {
  init: InitParams;
  process?: ProcessLimits;
}

export type ProcessState = 'starting' | 'healthy' | 'degraded' | 'stopped';

export interface ProcessStatus {
  state: ProcessState;
  pid?: number;
  restarts: number;
  detail?: string;
  rssMb?: number;
  startedAt?: number;
}

export interface AppProcessHostDeps {
  host: HostContext;
  /** 子进程 stdout/stderr 的每一行，以及监管自身的日志 */
  log: (level: 'log' | 'warn' | 'error', message: string) => void;
  /** 监管事件（exited、restarting、recovered、restart_failed、restart_exhausted、stopped、hung） */
  emit: (event: string, detail: Record<string, unknown>) => Promise<void> | void;
  /** 测试可替换 */
  fork?: (options: ForkAppHostOptions) => ChildProcess;
  backoffMs?: (attempt: number) => number;
  stableResetMs?: number;
  initTimeoutMs?: number;
}

const DEFAULTS = { shutdownGraceSec: 30, heartbeatSec: 10, maxRestarts: DEFAULT_MAX_RESTARTS };
const KILL_AFTER_SIGTERM_MS = 5_000;
const EXIT_AFTER_DEACTIVATE_MS = 2_000;

/** 代理所见的通道：指向当前子进程；没有可用子进程时立即失败（降级） */
class SwitchableRpc implements RpcLike {
  current?: RpcChannel;
  constructor(private readonly appId: string) {}

  get closed(): boolean {
    return !this.current || this.current.closed;
  }

  request<T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    const rpc = this.current;
    if (!rpc || rpc.closed) {
      return Promise.reject(new RpcError(APP_SERVICE_UNHEALTHY, `App ${this.appId} backend process is restarting`));
    }
    return rpc.request<T>(method, params, options);
  }

  notify(method: string, params?: unknown): void {
    if (this.current && !this.current.closed) this.current.notify(method, params);
  }
}

export class AppProcessHost {
  private child?: ChildProcess;
  private rpc?: RpcChannel;
  private readonly channel: SwitchableRpc;
  private readonly registry = new HostCallbackRegistry();
  private moduleRef?: ProxyModuleRef;
  private ready?: ReadyResult;
  private state: ProcessState = 'starting';
  private detail?: string;
  private restarts = 0;
  private rssMb?: number;
  private startedAt?: number;
  private stopping = false;
  private restarting = false;
  private heartbeat?: NodeJS.Timeout;
  private missedBeats = 0;
  private pingInFlight = false;
  private stableTimer?: NodeJS.Timeout;
  private readonly limits: Required<Omit<ProcessLimits, 'memoryMb'>> & { memoryMb?: number };

  constructor(
    private readonly spec: AppProcessSpec,
    private readonly deps: AppProcessHostDeps,
  ) {
    this.channel = new SwitchableRpc(spec.init.appId);
    this.limits = {
      memoryMb: spec.process?.memoryMb,
      shutdownGraceSec: spec.process?.shutdownGraceSec ?? DEFAULTS.shutdownGraceSec,
      heartbeatSec: spec.process?.heartbeatSec ?? DEFAULTS.heartbeatSec,
      maxRestarts: spec.process?.maxRestarts ?? DEFAULTS.maxRestarts,
    };
  }

  get appId(): string {
    return this.spec.init.appId;
  }

  /**
   * 授权状态变化（MC11）：写入 init 参数（子进程崩溃重启时 init 带最新状态），并通知当前子进程。
   * 没有可用子进程时通知被丢弃，重启后由 init 补上。
   */
  updateLicense(license: AppLicenseSnapshot): void {
    this.spec.init.license = { ...license };
    this.channel.notify(CHILD_METHODS.licenseChange, this.spec.init.license);
  }

  status(): ProcessStatus {
    return {
      state: this.state,
      pid: this.child?.pid,
      restarts: this.restarts,
      detail: this.detail,
      rssMb: this.rssMb,
      startedAt: this.startedAt,
    };
  }

  isDegraded(): { degraded: boolean; reason?: string } {
    if (this.state === 'degraded') {
      return { degraded: true, reason: `后端进程不可用：${this.detail ?? '未知原因'}` };
    }
    return { degraded: false };
  }

  /** 首次拉起；init 失败时结束子进程并抛错（激活失败） */
  async start(): Promise<ProxyModuleRef> {
    if (this.moduleRef) return this.moduleRef;
    try {
      this.ready = await this.spawn();
    } catch (err) {
      this.state = 'stopped';
      this.kill('SIGKILL');
      throw err;
    }
    this.moduleRef = createProxyModuleRef(this.channel, this.ready, this.registry, {
      appId: this.appId,
      deactivateTimeoutMs: this.limits.shutdownGraceSec * 1000,
    });
    this.state = 'healthy';
    this.startHeartbeat();
    return this.moduleRef;
  }

  /** 停止：可重复调用 */
  async stop(reason: string): Promise<void> {
    if (this.stopping && this.state === 'stopped') return;
    this.stopping = true;
    this.stopHeartbeat();
    if (this.stableTimer) clearTimeout(this.stableTimer);
    const child = this.child;
    const rpc = this.rpc;
    if (child && isAlive(child)) {
      const exited = waitExit(child);
      if (rpc && !rpc.closed) {
        await rpc
          .request(CHILD_METHODS.deactivate, { reason }, { timeoutMs: this.limits.shutdownGraceSec * 1000 })
          .catch(err => this.deps.log('warn', `[process] deactivate(${reason}) did not finish: ${err?.message ?? err}`));
      }
      if (!(await withTimeout(exited, EXIT_AFTER_DEACTIVATE_MS))) {
        this.deps.log('warn', `[process] still running after deactivate, sending SIGTERM`);
        child.kill('SIGTERM');
        if (!(await withTimeout(exited, KILL_AFTER_SIGTERM_MS))) {
          this.deps.log('error', `[process] still running after SIGTERM, sending SIGKILL`);
          child.kill('SIGKILL');
          await withTimeout(exited, KILL_AFTER_SIGTERM_MS);
        }
      }
    }
    this.rpc?.close('stopped');
    this.state = 'stopped';
    this.detail = undefined;
    await this.safeEmit('stopped', { reason });
  }

  // ── internals ──

  private async spawn(): Promise<ReadyResult> {
    const fork = this.deps.fork ?? forkAppHost;
    const child = fork({ cwd: this.spec.init.installDir, memoryMb: this.limits.memoryMb, stdio: 'pipe' });
    this.child = child;
    this.startedAt = Date.now();
    this.pipeOutput(child);
    const rpc = new RpcChannel(fromChildProcess(child), {
      defaultTimeoutMs: 30_000,
      log: (level, message) => this.deps.log(level, `[process] ${message}`),
    });
    this.rpc = rpc;
    registerHostServices(rpc, {
      appId: this.appId,
      host: this.deps.host,
      registry: this.registry,
      onFatal: info => this.deps.log('error', `[process] fatal ${info.kind ?? ''}: ${info.message ?? ''}`),
    });
    child.once('exit', (code, signal) => this.onExit(child, code, signal));
    child.once('error', err => this.deps.log('error', `[process] ${err.message}`));
    const ready = await rpc.request<ReadyResult>(CHILD_METHODS.init, this.spec.init, {
      timeoutMs: this.deps.initTimeoutMs ?? 60_000,
    });
    this.channel.current = rpc;
    return ready;
  }

  private pipeOutput(child: ChildProcess): void {
    const attach = (stream: NodeJS.ReadableStream | null | undefined, level: 'log' | 'error') => {
      if (!stream) return;
      readline.createInterface({ input: stream }).on('line', line => {
        if (line.trim()) this.deps.log(level, line);
      });
    };
    attach(child.stdout, 'log');
    attach(child.stderr, 'error');
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (child !== this.child) return;
    this.rpc?.close(`exited (code=${code}, signal=${signal})`);
    this.channel.current = undefined;
    this.stopHeartbeat();
    if (this.stopping) return;
    const detail = `进程退出（code=${code ?? 'null'}，signal=${signal ?? 'null'}）`;
    // 重启过程中的子进程在 init 阶段退出：由 attemptRestart 的失败分支处理
    if (this.restarting) {
      this.detail = detail;
      return;
    }
    this.state = 'degraded';
    this.detail = detail;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    this.deps.log('warn', `[process] ${detail}`);
    void this.safeEmit('exited', { code, signal });
    void this.attemptRestart(detail);
  }

  private async attemptRestart(reason: string): Promise<void> {
    if (this.restarting || this.stopping) return;
    if (!canRestart(this.restarts, this.limits.maxRestarts)) {
      if (this.restarts === this.limits.maxRestarts) {
        this.restarts++;
        this.deps.log('error', `[process] 重启次数耗尽（${this.limits.maxRestarts}），保持降级`);
        await this.safeEmit('restart_exhausted', { maxRestarts: this.limits.maxRestarts, reason });
      }
      return;
    }
    this.restarting = true;
    this.restarts++;
    const attempt = this.restarts;
    let failure: string | undefined;
    try {
      await sleep((this.deps.backoffMs ?? restartBackoffMs)(attempt));
      if (!this.stopping) {
        await this.safeEmit('restarting', { attempt, reason });
        this.deps.log('log', `[process] restart #${attempt}: ${reason}`);
        await this.spawn();
        if (this.stopping) {
          this.kill('SIGKILL');
        } else {
          if (this.ready?.hooks?.onActivate) {
            await this.channel.request(CHILD_METHODS.activate, {}, { timeoutMs: 5 * 60_000 });
          }
          this.state = 'healthy';
          this.detail = undefined;
          this.startHeartbeat();
          this.stableTimer = setTimeout(() => { this.restarts = 0; }, this.deps.stableResetMs ?? 60_000);
          this.stableTimer.unref?.();
          this.deps.log('log', `[process] restart succeeded`);
          await this.safeEmit('recovered', { attempt });
        }
      }
    } catch (err: any) {
      failure = err?.message ?? String(err);
      this.state = 'degraded';
      this.detail = failure;
      this.channel.current = undefined;
      this.kill('SIGKILL');
      await this.safeEmit('restart_failed', { attempt, detail: failure });
    }
    this.restarting = false;
    if (failure !== undefined && !this.stopping) await this.attemptRestart(failure);
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.missedBeats = 0;
    const periodMs = this.limits.heartbeatSec * 1000;
    this.heartbeat = setInterval(() => void this.beat(periodMs), periodMs);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private async beat(periodMs: number): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || rpc.closed || this.pingInFlight) {
      if (this.pingInFlight) this.onMissedBeat();
      return;
    }
    this.pingInFlight = true;
    try {
      const pong = await rpc.request<{ rssMb?: number }>(CHILD_METHODS.ping, {}, { timeoutMs: periodMs });
      this.missedBeats = 0;
      this.rssMb = pong?.rssMb;
    } catch (err: any) {
      if (err?.code !== APP_PROCESS_EXITED) this.onMissedBeat();
    } finally {
      this.pingInFlight = false;
    }
  }

  private onMissedBeat(): void {
    this.missedBeats++;
    if (this.missedBeats >= 2 && this.child && isAlive(this.child)) {
      this.deps.log('error', `[process] 心跳连续 ${this.missedBeats} 次无回应，结束进程`);
      void this.safeEmit('hung', { missedBeats: this.missedBeats });
      this.missedBeats = 0;
      this.kill('SIGKILL');
    }
  }

  private kill(signal: NodeJS.Signals): void {
    const child = this.child;
    if (child && isAlive(child)) child.kill(signal);
  }

  private async safeEmit(event: string, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.emit(event, detail);
    } catch {
      /* 事件落库失败不影响监管 */
    }
  }
}

function isAlive(child: ChildProcess): boolean {
  return child.exitCode === null && child.signalCode === null;
}

function waitExit(child: ChildProcess): Promise<void> {
  if (!isAlive(child)) return Promise.resolve();
  return new Promise(resolve => child.once('exit', () => resolve()));
}

async function withTimeout(p: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>(resolve => { timer = setTimeout(() => resolve(false), ms); });
  const done = p.then(() => true);
  const result = await Promise.race([done, timeout]);
  if (timer) clearTimeout(timer);
  return result;
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
