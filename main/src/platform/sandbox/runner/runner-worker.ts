/**
 * 插件执行线程（runner 进程中的 Worker，MC16 / T-P-23）。
 *
 * - 绑定代码（转译器生成，非插件作者提供）经 data: URL 导入；core 模块由主线程编译后传入；
 * - 每次调用重新实例化（新的线性内存），实例之间不共享状态；
 * - host 函数是同步的：插件调用 call/http 时向主线程发消息，用 Atomics.wait 等待主线程把回复写入共享缓冲区；
 * - CPU 与墙钟限额由主线程计时，超限时直接结束本线程。
 */
import { parentPort } from 'worker_threads';
import { BRIDGE_BUFFER_HEADER, FromWorker, RUNNER_CODES, ToWorker } from './runner-protocol';

interface Loaded {
  instantiate: (getCoreModule: (name: string) => WebAssembly.Module, imports: Record<string, unknown>, instantiateCore: (m: WebAssembly.Module, i?: WebAssembly.Imports) => WebAssembly.Instance) => { run(entry: string, input: string): unknown };
  modules: Map<string, WebAssembly.Module>;
  memoryBytes: number;
  bridged: boolean;
}

const MAX_LOGS_PER_CALL = 50;
const MAX_LOG_CHARS = 2000;
const BRIDGE_WAIT_LIMIT_MS = 600_000;

const port = parentPort!;
const loaded = new Map<string, Loaded>();
let bridgeBuffer: SharedArrayBuffer | undefined;

const send = (msg: FromWorker) => port.postMessage(msg);
const importEsm = (specifier: string): Promise<any> => import(specifier);

async function load(msg: Extract<ToWorker, { type: 'load' }>): Promise<void> {
  try {
    const url = `data:text/javascript;base64,${Buffer.from(msg.glue, 'utf8').toString('base64')}`;
    const mod = await importEsm(url);
    if (typeof mod.instantiate !== 'function') throw new Error('bindings have no instantiate()');
    loaded.set(msg.handle, {
      instantiate: mod.instantiate,
      modules: new Map(msg.modules),
      memoryBytes: msg.memoryBytes,
      bridged: msg.bridged,
    });
    send({ type: 'loaded', handle: msg.handle, ok: true });
  } catch (err: any) {
    send({ type: 'loaded', handle: msg.handle, ok: false, message: String(err?.message ?? err).slice(0, 300) });
  }
}

/** 同步等待主线程的桥回复（返回绑定代码约定的 { tag, val }） */
function waitBridge(call: string, method: 'call' | 'http', args: string[]): { tag: 'ok' | 'err'; val: string } {
  if (!bridgeBuffer) return { tag: 'err', val: JSON.stringify({ code: RUNNER_CODES.bridgeUnavailable, message: 'bridge buffer missing' }) };
  const header = new Int32Array(bridgeBuffer, 0, 2);
  Atomics.store(header, 0, 0);
  send({ type: 'bridge', call, method, args });
  const r = Atomics.wait(header, 0, 0, BRIDGE_WAIT_LIMIT_MS);
  if (r === 'timed-out') {
    return { tag: 'err', val: JSON.stringify({ code: RUNNER_CODES.bridgeTimeout, message: 'bridge reply timed out' }) };
  }
  const len = Atomics.load(header, 1);
  const text = Buffer.from(new Uint8Array(bridgeBuffer, BRIDGE_BUFFER_HEADER, len)).toString('utf8');
  const reply = JSON.parse(text);
  return reply?.tag === 'ok' ? { tag: 'ok', val: String(reply.val) } : { tag: 'err', val: String(reply?.val ?? '') };
}

function hostFor(call: string, bridged: boolean): Record<string, unknown> {
  if (!bridged) return {};
  let logs = 0;
  const strings = (args: unknown[]) => args.every(a => typeof a === 'string');
  const host = Object.freeze({
    call: (capability: unknown, input: unknown) => (strings([capability, input])
      ? waitBridge(call, 'call', [capability as string, input as string])
      : { tag: 'err', val: JSON.stringify({ code: 'PLUGIN_BRIDGE_INPUT_INVALID', message: 'arguments must be strings' }) }),
    http: (connection: unknown, operation: unknown, request: unknown) => (strings([connection, operation, request])
      ? waitBridge(call, 'http', [connection as string, operation as string, request as string])
      : { tag: 'err', val: JSON.stringify({ code: 'PLUGIN_BRIDGE_INPUT_INVALID', message: 'arguments must be strings' }) }),
    log: (level: unknown, message: unknown) => {
      if (logs >= MAX_LOGS_PER_CALL) return;
      logs++;
      send({ type: 'log', call, level: Number(level) & 0xff, message: String(message).slice(0, MAX_LOG_CHARS) });
    },
  });
  return { 'jianzhi:plugin/host': host };
}

function pluginCodeOf(payload: string): string | undefined {
  try {
    const parsed = JSON.parse(payload);
    return typeof parsed?.code === 'string' ? parsed.code.slice(0, 64) : undefined;
  } catch {
    return undefined;
  }
}

function run(msg: Extract<ToWorker, { type: 'run' }>): void {
  const art = loaded.get(msg.handle);
  if (!art) {
    send({ type: 'done', call: msg.call, ok: false, code: RUNNER_CODES.notFound, message: 'artifact not loaded in worker' });
    return;
  }
  const memories: WebAssembly.Memory[] = [];
  const nearCap = () => memories.some(m => {
    const remaining = art.memoryBytes - m.buffer.byteLength;
    return remaining < Math.max(2 * 1048576, art.memoryBytes / 4);
  });
  let api: { run(entry: string, input: string): unknown };
  try {
    api = art.instantiate(
      name => {
        const m = art.modules.get(name);
        if (!m) throw new Error(`unknown core module ${name}`);
        return m;
      },
      hostFor(msg.call, art.bridged),
      (module, imports) => {
        const instance = new WebAssembly.Instance(module, imports ?? {});
        for (const value of Object.values(instance.exports)) {
          if (value instanceof WebAssembly.Memory) memories.push(value);
        }
        return instance;
      },
    );
  } catch (err: any) {
    send({ type: 'done', call: msg.call, ok: false, code: RUNNER_CODES.instantiate, message: String(err?.message ?? err).slice(0, 300) });
    return;
  }
  if (msg.probe) {
    send({ type: 'done', call: msg.call, ok: true, output: '' });
    return;
  }
  try {
    const out = api.run(msg.entry, msg.input);
    if (typeof out !== 'string') {
      send({ type: 'done', call: msg.call, ok: false, code: RUNNER_CODES.outputInvalid, message: 'run() must return a string' });
      return;
    }
    if (Buffer.byteLength(out, 'utf8') > msg.maxOutputBytes) {
      send({ type: 'done', call: msg.call, ok: false, code: RUNNER_CODES.outputTooLarge, message: `output exceeds ${msg.maxOutputBytes} bytes` });
      return;
    }
    send({ type: 'done', call: msg.call, ok: true, output: out });
  } catch (err: any) {
    if (err && typeof err === 'object' && 'payload' in err && typeof err.payload === 'string') {
      // 插件返回了 err（result 的错误分支）
      const payload = err.payload.slice(0, 2000);
      send({ type: 'done', call: msg.call, ok: false, code: RUNNER_CODES.pluginError, message: payload, pluginCode: pluginCodeOf(payload) });
      return;
    }
    if (nearCap()) {
      send({ type: 'done', call: msg.call, ok: false, code: RUNNER_CODES.memory, message: `memory limit of ${art.memoryBytes} bytes reached` });
      return;
    }
    const text = String(err?.message ?? err).slice(0, 300);
    send({ type: 'done', call: msg.call, ok: false, code: RUNNER_CODES.trap, message: text });
  }
}

port.on('message', (msg: ToWorker | { type: 'buffer'; buffer: SharedArrayBuffer }) => {
  switch (msg.type) {
    case 'buffer':
      bridgeBuffer = msg.buffer;
      break;
    case 'load':
      void load(msg);
      break;
    case 'run':
      run(msg);
      break;
    case 'unload':
      loaded.delete(msg.handle);
      break;
  }
});
