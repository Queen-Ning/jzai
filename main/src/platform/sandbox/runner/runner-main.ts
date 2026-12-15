/**
 * 插件 runner 进程入口（MC16 / T-P-23）。由主台以
 *   node --permission --allow-fs-read=<主台编译产物> --allow-worker --disallow-code-generation-from-strings
 * 拉起，环境变量为空，工作目录为空的临时目录；不持有数据库凭据、工作区路径、应用密钥，不能写文件、
 * 不能起子进程，也不能读取主台配置（system.json、models.json 在 config/ 下，不在允许读取的范围内）。
 *
 * 职责：转译与编译制品（prepare）、按应用复用的 Worker 池、计时（CPU 与墙钟）与终止、把插件的
 * host.call / host.http 转给主台。能力是否开放、HTTP 请求如何发出都由主台决定，runner 只转发。
 */
import { Worker } from 'worker_threads';
import * as path from 'path';
import { RpcChannel, fromParentProcess } from '../../app-store/runtime/process/rpc-channel';
import { capCoreModule, WasmLimitError } from '../wasm-limits';
import { TranspileError, transpileComponent } from './transpiler';
import {
  BRIDGE_BUFFER_HEADER, BridgeReply, FromWorker, HelloParams, HelloResult, InvokeOutcome, InvokeParams,
  PrepareParams, PrepareResult, RUNNER_CODES, RUNNER_HOST_METHODS, RUNNER_METHODS, RUNNER_PROTOCOL, ToWorker, bridgeError,
} from './runner-protocol';

const TRANSPILER = 'jco-transpile 0.22.0';
const ABI = 'jianzhi:plugin/host@1.0.0';
const HOST_FUNCTIONS = new Set(['call', 'http', 'log']);
const TICK_MS = 10;
const IDLE_WORKER_MS = 60_000;
const MAX_BRIDGE_REPLY_BYTES = 1048576;

class RunnerError extends Error {
  constructor(readonly code: string, message: string) {
    super(message);
  }
}

interface Artifact {
  handle: string;
  glue: string;
  modules: Array<[string, WebAssembly.Module]>;
  memoryBytes: number;
  bridged: boolean;
}

interface ActiveCall {
  params: InvokeParams;
  slot: Slot;
  startedAt: number;
  bridgeMs: number;
  inBridgeSince?: number;
  finish: (outcome: InvokeOutcome) => void;
}

interface Slot {
  id: number;
  worker: Worker;
  pool: string;
  busy: boolean;
  dead: boolean;
  loaded: Set<string>;
  lastUsed: number;
  buffer: SharedArrayBuffer;
  pendingLoads: Map<string, (r: { ok: boolean; message?: string }) => void>;
  current?: ActiveCall;
}

let rpc: RpcChannel;
let maxInstances = 4;
let nextSlotId = 1;
const artifacts = new Map<string, Artifact>();
const slots = new Set<Slot>();
const waiting: Array<() => void> = [];

function workerSource(): { source: string; eval: true } {
  const isSource = __filename.endsWith('.ts');
  const file = path.join(__dirname, `runner-worker${isSource ? '.ts' : '.js'}`);
  const preload = isSource ? `require(${JSON.stringify(require.resolve('ts-node/register/transpile-only'))});` : '';
  return { source: `${preload}require(${JSON.stringify(file)});`, eval: true };
}

function spawnSlot(pool: string): Slot {
  const { source } = workerSource();
  const worker = new Worker(source, {
    eval: true,
    resourceLimits: { maxOldGenerationSizeMb: 128, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
    stdout: false,
    stderr: false,
  });
  const slot: Slot = {
    id: nextSlotId++,
    worker,
    pool,
    busy: false,
    dead: false,
    loaded: new Set(),
    lastUsed: Date.now(),
    buffer: new SharedArrayBuffer(BRIDGE_BUFFER_HEADER + MAX_BRIDGE_REPLY_BYTES),
    pendingLoads: new Map(),
  };
  worker.postMessage({ type: 'buffer', buffer: slot.buffer });
  worker.on('message', (msg: FromWorker) => onWorkerMessage(slot, msg));
  worker.on('error', (err: any) => {
    const code = err?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? RUNNER_CODES.memory : RUNNER_CODES.trap;
    retire(slot, code, String(err?.message ?? err).slice(0, 300));
  });
  worker.on('exit', () => retire(slot, RUNNER_CODES.trap, 'plugin worker exited'));
  slots.add(slot);
  return slot;
}

/** 结束一个 Worker；正在执行的调用以给定的码失败 */
function retire(slot: Slot, code: string, message: string): void {
  if (slot.dead) return;
  slot.dead = true;
  slots.delete(slot);
  for (const resolve of slot.pendingLoads.values()) resolve({ ok: false, message });
  slot.pendingLoads.clear();
  const active = slot.current;
  slot.current = undefined;
  if (active) active.finish(outcomeFail(active, code, message));
  void slot.worker.terminate().catch(() => undefined);
  wake();
}

function wake(): void {
  const next = waiting.shift();
  if (next) next();
}

function outcomeFail(call: ActiveCall, code: string, message: string, pluginCode?: string): InvokeOutcome {
  const now = Date.now();
  return { ok: false, code, message, ...(pluginCode ? { pluginCode } : {}), cpuMs: cpuOf(call, now), wallMs: now - call.startedAt };
}

function cpuOf(call: ActiveCall, now: number): number {
  const inBridge = call.inBridgeSince ? now - call.inBridgeSince : 0;
  return Math.max(0, now - call.startedAt - call.bridgeMs - inBridge);
}

/** 取一个空闲 Worker：优先同一应用且已加载该制品的，其次同一应用的，再次新建，最后挤掉别的应用的空闲 Worker */
async function acquireSlot(pool: string, handle: string): Promise<Slot> {
  for (;;) {
    const idle = [...slots].filter(s => !s.busy && !s.dead);
    const pick = idle.find(s => s.pool === pool && s.loaded.has(handle))
      ?? idle.find(s => s.pool === pool)
      ?? (slots.size < maxInstances ? spawnSlot(pool) : undefined);
    if (pick) {
      pick.busy = true;
      return pick;
    }
    const other = idle.find(s => s.pool !== pool);
    if (other) {
      retire(other, RUNNER_CODES.cancelled, 'worker reclaimed for another app');
      continue;
    }
    await new Promise<void>(resolve => waiting.push(resolve));
  }
}

function release(slot: Slot): void {
  slot.busy = false;
  slot.current = undefined;
  slot.lastUsed = Date.now();
  wake();
}

async function ensureLoaded(slot: Slot, art: Artifact): Promise<void> {
  if (slot.loaded.has(art.handle)) return;
  const result = await new Promise<{ ok: boolean; message?: string }>(resolve => {
    slot.pendingLoads.set(art.handle, resolve);
    const msg: ToWorker = { type: 'load', handle: art.handle, glue: art.glue, modules: art.modules, memoryBytes: art.memoryBytes, bridged: art.bridged };
    slot.worker.postMessage(msg);
  });
  if (!result.ok) throw new RunnerError(RUNNER_CODES.instantiate, result.message ?? 'bindings failed to load');
  slot.loaded.add(art.handle);
}

function onWorkerMessage(slot: Slot, msg: FromWorker): void {
  switch (msg.type) {
    case 'loaded': {
      const resolve = slot.pendingLoads.get(msg.handle);
      slot.pendingLoads.delete(msg.handle);
      resolve?.(msg.ok ? { ok: true } : { ok: false, message: msg.message });
      break;
    }
    case 'log': {
      if (slot.current?.params.call === msg.call) {
        rpc.notify(RUNNER_HOST_METHODS.pluginLog, { call: msg.call, level: msg.level, message: msg.message });
      }
      break;
    }
    case 'bridge':
      void handleBridge(slot, msg);
      break;
    case 'done': {
      const active = slot.current;
      if (!active || active.params.call !== msg.call) return;
      const now = Date.now();
      active.finish(msg.ok
        ? { ok: true, output: msg.output, cpuMs: cpuOf(active, now), wallMs: now - active.startedAt }
        : outcomeFail(active, msg.code, msg.message, msg.pluginCode));
      break;
    }
  }
}

function writeReply(slot: Slot, reply: BridgeReply): void {
  let bytes = Buffer.from(JSON.stringify(reply), 'utf8');
  if (bytes.length > MAX_BRIDGE_REPLY_BYTES) {
    bytes = Buffer.from(JSON.stringify(bridgeError('PLUGIN_BRIDGE_HOST_ERROR', 'bridge reply is too large')), 'utf8');
  }
  new Uint8Array(slot.buffer, BRIDGE_BUFFER_HEADER, bytes.length).set(bytes);
  const header = new Int32Array(slot.buffer, 0, 2);
  Atomics.store(header, 1, bytes.length);
  Atomics.store(header, 0, 1);
  Atomics.notify(header, 0);
}

async function handleBridge(slot: Slot, msg: Extract<FromWorker, { type: 'bridge' }>): Promise<void> {
  const active = slot.current;
  if (!active || active.params.call !== msg.call) return;
  active.inBridgeSince = Date.now();
  let reply: BridgeReply;
  try {
    // 墙钟上限由计时器终止插件；桥请求多等 1 秒，保证超时时插件被终止（PLUGIN_TIMEOUT），而不是先收到桥错误
    const remaining = Math.max(1, active.params.timeoutMs - (Date.now() - active.startedAt)) + 1000;
    const params = msg.method === 'call'
      ? { call: msg.call, capability: msg.args[0], input: msg.args[1] }
      : { call: msg.call, connection: msg.args[0], operation: msg.args[1], request: msg.args[2] };
    const method = msg.method === 'call' ? RUNNER_HOST_METHODS.bridgeCall : RUNNER_HOST_METHODS.bridgeHttp;
    const result = await rpc.request<BridgeReply>(method, params, { timeoutMs: remaining });
    reply = result && (result.tag === 'ok' || result.tag === 'err') && typeof result.val === 'string'
      ? result
      : bridgeError('PLUGIN_BRIDGE_HOST_ERROR', 'invalid bridge reply');
  } catch (err: any) {
    reply = bridgeError(err?.code === 'RPC_TIMEOUT' ? RUNNER_CODES.bridgeTimeout : 'PLUGIN_BRIDGE_HOST_ERROR', String(err?.message ?? err).slice(0, 300));
  }
  if (slot.current !== active) return; // 调用已结束（超时被终止）
  active.bridgeMs += Date.now() - (active.inBridgeSince ?? Date.now());
  active.inBridgeSince = undefined;
  writeReply(slot, reply);
}

// ── 计时：每 10 毫秒检查 CPU（不含桥等待）与墙钟 ──

const ticker = setInterval(() => {
  const now = Date.now();
  for (const slot of slots) {
    const call = slot.current;
    if (!call) {
      if (!slot.busy && now - slot.lastUsed > IDLE_WORKER_MS) retire(slot, RUNNER_CODES.cancelled, 'idle');
      continue;
    }
    if (now - call.startedAt > call.params.timeoutMs) {
      retire(slot, RUNNER_CODES.timeout, `wall-clock limit of ${call.params.timeoutMs} ms exceeded`);
    } else if (cpuOf(call, now) > call.params.cpuMs) {
      retire(slot, RUNNER_CODES.fuel, `fuel (CPU time) limit of ${call.params.cpuMs} ms exceeded`);
    }
  }
}, TICK_MS);
ticker.unref();

// ── 协议处理 ──

async function prepare(p: PrepareParams): Promise<PrepareResult> {
  const started = Date.now();
  if (!p || typeof p.handle !== 'string' || !(p.bytes instanceof Uint8Array)) throw new RunnerError(RUNNER_CODES.invalid, 'invalid prepare params');
  let t;
  try {
    t = await transpileComponent(p.bytes);
  } catch (err: any) {
    throw new RunnerError(RUNNER_CODES.invalid, err instanceof TranspileError ? err.message : String(err?.message ?? err));
  }
  const bridged = p.mode === 'bridged';
  const allowedImports = bridged ? ['jianzhi:plugin/host'] : [];
  const deniedImports = t.imports.filter(i => !allowedImports.includes(i));
  const deniedFunctions = t.hostFunctions.filter(f => !HOST_FUNCTIONS.has(f));
  if (deniedImports.length || deniedFunctions.length) {
    throw new RunnerError(RUNNER_CODES.importDenied, `imports not allowed: ${[...deniedImports, ...deniedFunctions].join(', ')}`);
  }
  if (!t.exports.some(([n, k]) => n === 'run' && k === 'function')) throw new RunnerError(RUNNER_CODES.exportMissing, 'component must export run');
  // 绑定代码由转译器生成，不应含有模块导入；出现即视为异常（纵深防御）
  if (/^\s*import\s/m.test(t.glue) || /\brequire\s*\(/.test(t.glue)) throw new RunnerError(RUNNER_CODES.invalid, 'unexpected imports in generated bindings');
  const modules: Array<[string, WebAssembly.Module]> = [];
  for (const [name, bytes] of t.coreModules) {
    let capped: Uint8Array;
    try {
      capped = capCoreModule(bytes, { memoryBytes: p.memoryBytes }).bytes;
    } catch (err: any) {
      throw new RunnerError(err instanceof WasmLimitError ? err.code : RUNNER_CODES.invalid, `${name}: ${err?.message ?? err}`);
    }
    try {
      modules.push([name, await WebAssembly.compile(capped as Uint8Array<ArrayBuffer>)]);
    } catch (err: any) {
      throw new RunnerError(RUNNER_CODES.invalid, `${name}: ${String(err?.message ?? err).slice(0, 200)}`);
    }
  }
  const art: Artifact = { handle: p.handle, glue: t.glue, modules, memoryBytes: p.memoryBytes, bridged };
  // 试实例化一次：链接错误、数据段超出内存上限等在 prepare 阶段暴露
  const probe = await execute(art, {
    call: `probe:${p.handle}`, handle: p.handle, pool: `probe:${p.handle}`, entry: 'run', input: '',
    cpuMs: 5_000, timeoutMs: 10_000, maxOutputBytes: 1, maxBridgeReplyBytes: 0,
  }, true);
  if (!probe.ok) throw new RunnerError(probe.code === RUNNER_CODES.memory ? RUNNER_CODES.memoryTooLarge : RUNNER_CODES.instantiate, probe.message);
  artifacts.set(p.handle, art);
  return {
    imports: t.imports,
    hostFunctions: t.hostFunctions,
    coreModules: modules.length,
    glueBytes: Buffer.byteLength(t.glue),
    prepareMs: Date.now() - started,
  };
}

async function execute(art: Artifact, p: InvokeParams, probe = false): Promise<InvokeOutcome> {
  const slot = await acquireSlot(p.pool, art.handle);
  try {
    await ensureLoaded(slot, art);
  } catch (err: any) {
    retire(slot, RUNNER_CODES.instantiate, String(err?.message ?? err));
    return { ok: false, code: err?.code ?? RUNNER_CODES.instantiate, message: String(err?.message ?? err), cpuMs: 0, wallMs: 0 };
  }
  return new Promise<InvokeOutcome>(resolve => {
    let settled = false;
    const active: ActiveCall = {
      params: p,
      slot,
      startedAt: Date.now(),
      bridgeMs: 0,
      finish: outcome => {
        if (settled) return;
        settled = true;
        if (!slot.dead) {
          // 失败后不复用该 Worker（避免残留状态），成功则放回池中
          if (outcome.ok) release(slot);
          else retire(slot, outcome.code, outcome.message);
        }
        resolve(outcome);
      },
    };
    slot.current = active;
    const msg: ToWorker = { type: 'run', call: p.call, handle: art.handle, entry: p.entry, input: p.input, maxOutputBytes: p.maxOutputBytes, probe };
    slot.worker.postMessage(msg);
  });
}

async function invoke(p: InvokeParams, signal: AbortSignal): Promise<InvokeOutcome> {
  const art = artifacts.get(p.handle);
  if (!art) return { ok: false, code: RUNNER_CODES.notFound, message: `artifact ${p.handle} is not prepared`, cpuMs: 0, wallMs: 0 };
  const running = execute(art, p);
  const onAbort = () => {
    for (const slot of slots) {
      if (slot.current?.params.call === p.call) retire(slot, RUNNER_CODES.cancelled, 'cancelled by host');
    }
  };
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    return await running;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

function dispose(handle: string): { ok: true } {
  artifacts.delete(handle);
  for (const slot of slots) {
    if (slot.loaded.has(handle)) {
      slot.loaded.delete(handle);
      if (!slot.dead) slot.worker.postMessage({ type: 'unload', handle } satisfies ToWorker);
    }
  }
  return { ok: true };
}

function main(): void {
  if (typeof process.send !== 'function') {
    console.error('sandbox runner must be started by the platform with an IPC channel');
    process.exit(2);
  }
  rpc = new RpcChannel(fromParentProcess(), { defaultTimeoutMs: 30_000 });
  const wrap = (fn: (p: any, signal: AbortSignal) => unknown) => async (p: any, ctx: { signal: AbortSignal }) => {
    try {
      return await fn(p, ctx.signal);
    } catch (err: any) {
      if (err instanceof RunnerError) throw Object.assign(new Error(err.message), { code: err.code });
      throw err;
    }
  };
  rpc.onRequest(RUNNER_METHODS.hello, wrap((p: HelloParams): HelloResult => {
    if (p && Number.isInteger(p.maxInstances) && p.maxInstances > 0) maxInstances = p.maxInstances;
    const permission = (process as any).permission as { has(scope: string, ref?: string): boolean } | undefined;
    const has = (scope: string, ref?: string) => (permission ? permission.has(scope, ref) : true);
    const readable: Record<string, boolean> = {};
    for (const target of Array.isArray(p?.probeReadPaths) ? p.probeReadPaths.slice(0, 16) : []) {
      if (typeof target === 'string') readable[target] = has('fs.read', target);
    }
    return {
      protocol: RUNNER_PROTOCOL,
      node: process.version,
      transpiler: TRANSPILER,
      abi: ABI,
      permissionModel: typeof permission?.has === 'function',
      pid: process.pid,
      self: { readable, canWrite: has('fs.write'), canSpawn: has('child'), envKeys: Object.keys(process.env).sort() },
    };
  }));
  rpc.onRequest(RUNNER_METHODS.prepare, wrap(p => prepare(p as PrepareParams)));
  rpc.onRequest(RUNNER_METHODS.invoke, wrap((p, signal) => invoke(p as InvokeParams, signal)));
  rpc.onRequest(RUNNER_METHODS.dispose, wrap(p => dispose(String((p as { handle?: unknown })?.handle ?? ''))));
  rpc.onRequest(RUNNER_METHODS.ping, wrap(() => ({
    ok: true,
    rssMb: Math.round(process.memoryUsage().rss / 1048576),
    workers: slots.size,
    artifacts: artifacts.size,
  })));
  process.on('disconnect', () => process.exit(0));
  process.on('uncaughtException', err => {
    console.error(`[sandbox-runner] uncaughtException: ${err?.stack ?? err}`);
    process.exit(1);
  });
  process.on('unhandledRejection', reason => {
    console.error(`[sandbox-runner] unhandledRejection: ${String(reason)}`);
    process.exit(1);
  });
}

main();
