/**
 * 插件 runner 进程的拉起与监管（MC16 / T-P-23）。
 *
 * - 按需拉起：第一次 prepare 时启动，sandbox 未启用时从不启动；
 * - 拉起前核对 runner/vendor 中转译器文件的 sha256（与 SHA256SUMS 一致才启动）；
 * - 子进程参数：Node 权限模型（只读主台编译产物与 package.json，允许 Worker，禁止由字符串生成代码），
 *   环境变量为空（源码方式运行时只有 TS_NODE_PROJECT），stdin 关闭；
 * - 崩溃：进行中的请求以 APP_PROCESS_EXITED 失败（服务层转为 PLUGIN_RUNTIME_EXITED），按 1、2、4…30 秒退避重启，
 *   重启后由 onRestarted 重新准备仍在用的制品；连续重启 5 次失败后保持降级，60 秒后的下一次请求再尝试；
 * - 心跳：每 10 秒 ping，连续两次无回应视为挂死并结束进程。
 */
import { ChildProcess, spawn } from 'child_process';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { APP_PROCESS_EXITED, RpcChannel, fromChildProcess } from '../app-store/runtime/process/rpc-channel';
import { canRestart, restartBackoffMs } from '../app-store/runtime/supervision';
import {
  BridgeReply, HelloResult, RUNNER_HOST_METHODS, RUNNER_METHODS, RUNNER_PROTOCOL,
} from './runner/runner-protocol';
import { VENDOR_DIR } from './runner/transpiler';
import { SandboxError } from './sandbox.types';

export type RunnerState = 'stopped' | 'starting' | 'healthy' | 'degraded';

export interface RunnerSpawnSpec {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export interface RunnerClientDeps {
  maxInstances: () => number;
  runnerMemoryMb: () => number;
  runnerPath?: () => string | undefined;
  onBridge: (method: 'call' | 'http', params: Record<string, unknown>) => Promise<BridgeReply>;
  onLog: (params: { call?: string; level?: number; message?: string }) => void;
  /** 进程级事件（started、exited、restarting、recovered、restart_failed、restart_exhausted、hung、stopped） */
  onEvent: (event: string, detail: Record<string, unknown>) => void;
  /** 重启成功后调用：重新准备仍在用的制品 */
  onRestarted: () => Promise<void>;
  log: (level: 'log' | 'warn' | 'error', message: string) => void;
  /** 拉起后让 runner 自检的路径（主台 config/、工作区等），都应不可读 */
  probeReadPaths?: () => string[];
  /** 测试替换 */
  spawn?: (spec: RunnerSpawnSpec) => ChildProcess;
  backoffMs?: (attempt: number) => number;
  heartbeatMs?: number;
  retryAfterExhaustedMs?: number;
  maxRestarts?: number;
}

const DEFAULT_MAX_RESTARTS = 5;
const STABLE_RESET_MS = 60_000;

/** 主台源码或编译产物的根（<main>/src 或 <main>/dist）与主台根目录 */
export function runnerPaths(): { codeRoot: string; mainRoot: string; entry: string; isSource: boolean } {
  const isSource = __filename.endsWith('.ts');
  const codeRoot = path.resolve(__dirname, '..', '..');
  const mainRoot = path.resolve(codeRoot, '..');
  const entry = path.join(__dirname, 'runner', `runner-main${isSource ? '.ts' : '.js'}`);
  return { codeRoot, mainRoot, entry, isSource };
}

/** 拉起参数（导出供测试核对） */
export function buildRunnerSpawnSpec(opts: { runnerMemoryMb: number; runnerPath?: string }): RunnerSpawnSpec {
  const { codeRoot, mainRoot, entry, isSource } = runnerPaths();
  const target = opts.runnerPath ?? entry;
  const read = [codeRoot, path.join(mainRoot, 'package.json')];
  if (opts.runnerPath) read.push(path.dirname(opts.runnerPath));
  const args = [
    '--permission',
    ...read.map(p => `--allow-fs-read=${p}`),
    '--allow-worker',
    '--disallow-code-generation-from-strings',
    `--max-old-space-size=${Math.floor(opts.runnerMemoryMb)}`,
  ];
  const env: NodeJS.ProcessEnv = {};
  if (isSource && !opts.runnerPath) {
    // 开发与测试：源码经 ts-node 加载，需要读取依赖与 tsconfig
    args.push(`--allow-fs-read=${path.join(mainRoot, 'node_modules')}`, `--allow-fs-read=${path.join(mainRoot, 'tsconfig.json')}`);
    args.push('-r', require.resolve('ts-node/register/transpile-only'));
    env.TS_NODE_PROJECT = path.join(mainRoot, 'tsconfig.json');
  }
  // Windows 上 Node 需要 SystemRoot 才能初始化加密等系统接口
  if (process.platform === 'win32' && process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  return { command: process.execPath, args: [...args, target], cwd: codeRoot, env };
}

/** 核对随主台发行的转译器文件；返回 null 表示一致 */
export function verifyRunnerIntegrity(dir = VENDOR_DIR): string | null {
  const sumsFile = path.join(dir, 'SHA256SUMS');
  if (!fs.existsSync(sumsFile)) return `missing ${sumsFile}`;
  const lines = fs.readFileSync(sumsFile, 'utf8').split('\n').map(l => l.trim()).filter(Boolean);
  if (lines.length === 0) return 'SHA256SUMS is empty';
  for (const line of lines) {
    const m = /^([0-9a-f]{64})\s+\*?(.+)$/.exec(line);
    if (!m) return `malformed SHA256SUMS line: ${line}`;
    const file = path.join(dir, m[2]);
    if (!fs.existsSync(file)) return `missing ${m[2]}`;
    const actual = createHash('sha256').update(fs.readFileSync(file)).digest('hex');
    if (actual !== m[1]) return `sha256 mismatch for ${m[2]}`;
  }
  return null;
}

function defaultSpawn(spec: RunnerSpawnSpec): ChildProcess {
  return spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    serialization: 'advanced',
    windowsHide: true,
  });
}

export class SandboxRunnerClient {
  private child?: ChildProcess;
  private rpc?: RpcChannel;
  private state: RunnerState = 'stopped';
  private detail?: string;
  private restarts = 0;
  private startedAt?: number;
  private hello?: HelloResult;
  private rssMb?: number;
  private starting?: Promise<void>;
  private stopping = false;
  private restarting = false;
  private exhaustedAt?: number;
  private heartbeat?: NodeJS.Timeout;
  private stableTimer?: NodeJS.Timeout;
  private missedBeats = 0;
  private pingInFlight = false;
  private integrityProblem: string | null | undefined;

  constructor(private readonly deps: RunnerClientDeps) {}

  status() {
    return {
      state: this.state,
      pid: this.child?.pid,
      restarts: this.restarts,
      detail: this.detail,
      startedAt: this.startedAt ? new Date(this.startedAt).toISOString() : undefined,
      rssMb: this.rssMb,
      hello: this.hello,
    };
  }

  integrity(): { ok: boolean; detail?: string } {
    if (this.integrityProblem === undefined) this.integrityProblem = verifyRunnerIntegrity();
    return this.integrityProblem ? { ok: false, detail: this.integrityProblem } : { ok: true };
  }

  /** 启动（若未启动）并等待就绪；降级且仍在退避中时抛 PLUGIN_RUNTIME_UNAVAILABLE */
  async ensureStarted(): Promise<void> {
    if (this.state === 'healthy') {
      if (this.rpc && !this.rpc.closed) return;
      // IPC 已断开、退出事件尚未到达：由崩溃处理负责重启，这里不另起进程
      throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', 'plugin runner is restarting');
    }
    if (this.starting) return this.starting;
    if (this.state === 'starting') throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', 'plugin runner is restarting');
    if (this.state === 'degraded') {
      const retryAfter = this.deps.retryAfterExhaustedMs ?? 60_000;
      if (this.restarting || !this.exhaustedAt || Date.now() - this.exhaustedAt < retryAfter) {
        throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', `plugin runner is not available: ${this.detail ?? 'restarting'}`);
      }
      this.restarts = 0;
      this.exhaustedAt = undefined;
    }
    this.stopping = false;
    this.starting = this.spawnAndHandshake()
      .then(() => {
        this.state = 'healthy';
        this.detail = undefined;
        this.startHeartbeat();
        this.deps.onEvent('started', { pid: this.child?.pid });
      })
      .catch(err => {
        this.state = 'degraded';
        this.detail = String(err?.message ?? err);
        this.exhaustedAt = Date.now();
        this.kill('SIGKILL');
        throw err instanceof SandboxError ? err : new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', `plugin runner failed to start: ${this.detail}`);
      })
      .finally(() => { this.starting = undefined; });
    return this.starting;
  }

  isRunning(): boolean {
    return !!this.child && this.child.exitCode === null && this.child.signalCode === null;
  }

  async request<T>(method: string, params: unknown, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<T> {
    await this.ensureStarted();
    const rpc = this.rpc;
    if (!rpc || rpc.closed) throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', 'plugin runner is restarting');
    return rpc.request<T>(method, params, options);
  }

  async stop(reason: string): Promise<void> {
    this.stopping = true;
    this.stopHeartbeat();
    if (this.stableTimer) clearTimeout(this.stableTimer);
    const child = this.child;
    if (child && this.isRunning()) {
      const exited = new Promise<void>(resolve => child.once('exit', () => resolve()));
      child.kill('SIGTERM');
      const timer = setTimeout(() => { if (this.isRunning()) child.kill('SIGKILL'); }, 3000);
      timer.unref?.();
      await exited;
      clearTimeout(timer);
    }
    this.rpc?.close('stopped');
    this.rpc = undefined;
    this.state = 'stopped';
    this.deps.onEvent('stopped', { reason });
  }

  /** 测试与故障演练用：直接结束 runner 进程（随后按崩溃处理） */
  killForTest(signal: NodeJS.Signals = 'SIGKILL'): void {
    this.kill(signal);
  }

  // ── 内部 ──

  private async spawnAndHandshake(): Promise<void> {
    const integrity = this.integrity();
    if (!integrity.ok) throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', `runner files failed verification: ${integrity.detail}`);
    this.state = 'starting';
    const spec = buildRunnerSpawnSpec({ runnerMemoryMb: this.deps.runnerMemoryMb(), runnerPath: this.deps.runnerPath?.() });
    const child = (this.deps.spawn ?? defaultSpawn)(spec);
    this.child = child;
    this.startedAt = Date.now();
    const attach = (stream: NodeJS.ReadableStream | null | undefined, level: 'log' | 'error') => {
      if (!stream) return;
      readline.createInterface({ input: stream }).on('line', line => {
        // Node 对 --allow-worker 的固定安全提示不写入日志
        if (!line.trim() || /SecurityWarning: The flag --allow-worker|node --trace-warnings/.test(line)) return;
        this.deps.log(level, `[sandbox-runner] ${line}`);
      });
    };
    attach(child.stdout, 'log');
    attach(child.stderr, 'error');
    const rpc = new RpcChannel(fromChildProcess(child), {
      defaultTimeoutMs: 30_000,
      log: (level, message) => this.deps.log(level, `[sandbox-runner] ${message}`),
    });
    this.rpc = rpc;
    rpc.onRequest(RUNNER_HOST_METHODS.bridgeCall, p => this.deps.onBridge('call', p ?? {}));
    rpc.onRequest(RUNNER_HOST_METHODS.bridgeHttp, p => this.deps.onBridge('http', p ?? {}));
    rpc.onNotify(RUNNER_HOST_METHODS.pluginLog, p => this.deps.onLog(p ?? {}));
    child.once('exit', (code, signal) => this.onExit(child, code, signal));
    child.once('error', err => this.deps.log('error', `[sandbox-runner] ${err.message}`));
    const probeReadPaths = this.deps.probeReadPaths?.() ?? [];
    const hello = await rpc.request<HelloResult>(RUNNER_METHODS.hello, { maxInstances: this.deps.maxInstances(), probeReadPaths }, { timeoutMs: 30_000 });
    if (!hello || hello.protocol !== RUNNER_PROTOCOL) {
      throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', `runner protocol ${hello?.protocol} does not match ${RUNNER_PROTOCOL}`);
    }
    if (!hello.permissionModel) throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', 'runner started without the Node permission model');
    // 自检：主台配置、工作区等不可读，不能写文件、不能起子进程；任一不满足即不使用该 runner
    const leaks = Object.entries(hello.self?.readable ?? {}).filter(([, ok]) => ok).map(([p]) => p);
    if (leaks.length || hello.self?.canWrite || hello.self?.canSpawn) {
      throw new SandboxError('PLUGIN_RUNTIME_UNAVAILABLE', `runner isolation check failed (readable: ${leaks.join(', ') || 'none'}, write: ${!!hello.self?.canWrite}, spawn: ${!!hello.self?.canSpawn})`);
    }
    this.hello = hello;
  }

  private onExit(child: ChildProcess, code: number | null, signal: NodeJS.Signals | null): void {
    if (child !== this.child) return;
    this.rpc?.close(`exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
    this.stopHeartbeat();
    if (this.stopping) return;
    const detail = `runner exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
    this.deps.log('warn', `[sandbox-runner] ${detail}`);
    this.deps.onEvent('exited', { code, signal });
    if (this.state === 'starting') return; // 启动阶段退出：由 ensureStarted 的失败分支处理
    this.state = 'degraded';
    this.detail = detail;
    if (this.stableTimer) clearTimeout(this.stableTimer);
    void this.restartLoop(detail);
  }

  private async restartLoop(reason: string): Promise<void> {
    if (this.restarting || this.stopping) return;
    this.restarting = true;
    try {
      const max = this.deps.maxRestarts ?? DEFAULT_MAX_RESTARTS;
      let lastError = reason;
      while (!this.stopping) {
        if (!canRestart(this.restarts, max)) {
          this.exhaustedAt = Date.now();
          this.detail = `restart attempts exhausted: ${lastError}`;
          this.deps.onEvent('restart_exhausted', { maxRestarts: max, reason: lastError });
          return;
        }
        this.restarts++;
        const attempt = this.restarts;
        await new Promise(r => setTimeout(r, (this.deps.backoffMs ?? restartBackoffMs)(attempt)));
        if (this.stopping) return;
        this.deps.onEvent('restarting', { attempt, reason: lastError });
        try {
          await this.spawnAndHandshake();
          this.state = 'healthy';
          this.detail = undefined;
          this.startHeartbeat();
          await this.deps.onRestarted();
          this.stableTimer = setTimeout(() => { this.restarts = 0; }, STABLE_RESET_MS);
          this.stableTimer.unref?.();
          this.deps.onEvent('recovered', { attempt });
          return;
        } catch (err: any) {
          lastError = String(err?.message ?? err);
          this.state = 'degraded';
          this.detail = lastError;
          this.kill('SIGKILL');
          this.deps.onEvent('restart_failed', { attempt, detail: lastError });
        }
      }
    } finally {
      this.restarting = false;
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.missedBeats = 0;
    const period = this.deps.heartbeatMs ?? 10_000;
    this.heartbeat = setInterval(() => void this.beat(period), period);
    this.heartbeat.unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = undefined;
  }

  private async beat(period: number): Promise<void> {
    const rpc = this.rpc;
    if (!rpc || rpc.closed) return;
    if (this.pingInFlight) {
      this.missedBeats++;
      if (this.missedBeats >= 2 && this.isRunning()) {
        this.deps.log('error', `[sandbox-runner] heartbeat missed ${this.missedBeats} times, killing runner`);
        this.deps.onEvent('hung', { missedBeats: this.missedBeats });
        this.missedBeats = 0;
        this.kill('SIGKILL');
      }
      return;
    }
    this.pingInFlight = true;
    try {
      const pong = await rpc.request<{ rssMb?: number }>(RUNNER_METHODS.ping, {}, { timeoutMs: period });
      this.missedBeats = 0;
      this.rssMb = pong?.rssMb;
    } catch (err: any) {
      if (err?.code !== APP_PROCESS_EXITED) this.missedBeats++;
    } finally {
      this.pingInFlight = false;
    }
  }

  private kill(signal: NodeJS.Signals): void {
    if (this.child && this.isRunning()) this.child.kill(signal);
  }
}
