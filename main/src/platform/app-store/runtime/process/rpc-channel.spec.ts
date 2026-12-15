import { fork, ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { types } from 'util';
import {
  APP_PROCESS_EXITED,
  RPC_CANCELLED,
  RPC_METHOD_NOT_FOUND,
  RPC_SERIALIZE_ERROR,
  RPC_TIMEOUT,
  RpcChannel,
  RpcError,
  createMemoryTransportPair,
  fromChildProcess,
} from './rpc-channel';

function pair(defaultTimeoutMs = 1000) {
  const t = createMemoryTransportPair();
  const parent = new RpcChannel(t.a, { defaultTimeoutMs });
  const child = new RpcChannel(t.b, { defaultTimeoutMs });
  return { parent, child, close: t.close };
}

async function expectRpcError(p: Promise<unknown>, code: string): Promise<RpcError> {
  try {
    await p;
  } catch (err) {
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).code).toBe(code);
    return err as RpcError;
  }
  throw new Error(`expected RpcError ${code}`);
}

describe('RpcChannel (memory transport)', () => {
  it('round-trips a request and response', async () => {
    const { parent, child } = pair();
    child.onRequest('add', ({ a, b }) => a + b);
    await expect(parent.request('add', { a: 2, b: 3 })).resolves.toBe(5);
    expect(parent.pendingCount()).toBe(0);
  });

  // T-P-13-C01
  it('fails with RPC_TIMEOUT when the peer never replies and leaves no pending entry', async () => {
    const { parent, child } = pair();
    let cancelledOnPeer = false;
    child.onRequest('hang', (_p, ctx) => new Promise(resolve => {
      ctx.signal.addEventListener('abort', () => { cancelledOnPeer = true; resolve(undefined); });
    }));
    const started = Date.now();
    await expectRpcError(parent.request('hang', {}, { timeoutMs: 100 }), RPC_TIMEOUT);
    expect(Date.now() - started).toBeGreaterThanOrEqual(90);
    expect(parent.pendingCount()).toBe(0);
    await new Promise(r => setTimeout(r, 20));
    expect(cancelledOnPeer).toBe(true);
    expect(child.inFlightCount()).toBe(0);
  });

  // T-P-13-C02
  it('sends $/cancel to the peer and fails with RPC_CANCELLED on abort', async () => {
    const { parent, child } = pair();
    let peerSignal: AbortSignal | undefined;
    let entered!: () => void;
    const enteredP = new Promise<void>(r => { entered = r; });
    child.onRequest('slow', (_p, ctx) => {
      peerSignal = ctx.signal;
      entered();
      return new Promise(() => undefined);
    });
    const controller = new AbortController();
    const req = parent.request('slow', {}, { signal: controller.signal, timeoutMs: 0 });
    await enteredP;
    controller.abort();
    await expectRpcError(req, RPC_CANCELLED);
    await new Promise(r => setTimeout(r, 20));
    expect(peerSignal?.aborted).toBe(true);
    expect(parent.pendingCount()).toBe(0);
  });

  it('rejects immediately when the signal is already aborted', async () => {
    const { parent } = pair();
    const controller = new AbortController();
    controller.abort();
    await expectRpcError(parent.request('x', {}, { signal: controller.signal }), RPC_CANCELLED);
  });

  // T-P-13-C03
  it('fails every pending request with APP_PROCESS_EXITED when the peer exits', async () => {
    const { parent, child, close } = pair();
    child.onRequest('hang', () => new Promise(() => undefined));
    const reqs = [1, 2, 3].map(() => parent.request('hang', {}, { timeoutMs: 0 }));
    await new Promise(r => setTimeout(r, 10));
    expect(parent.pendingCount()).toBe(3);
    close('peer exited');
    for (const r of reqs) await expectRpcError(r, APP_PROCESS_EXITED);
    expect(parent.pendingCount()).toBe(0);
    expect(parent.closed).toBe(true);
    await expectRpcError(parent.request('anything'), APP_PROCESS_EXITED);
  });

  // T-P-13-C04
  it('keeps Date, Buffer and BigInt types across the channel', async () => {
    const { parent, child } = pair();
    child.onRequest('echo', p => p);
    const sent = { at: new Date('2026-11-06T00:00:00Z'), bytes: Buffer.from('见智'), big: 2n ** 70n, nested: { m: new Map([['k', 1]]) } };
    const got = await parent.request<typeof sent>('echo', sent);
    // jest 的测试环境是独立 realm，跨 realm 的 Date/Map 用 util.types 判断
    expect(types.isDate(got.at)).toBe(true);
    expect(got.at.getTime()).toBe(sent.at.getTime());
    expect(Buffer.isBuffer(got.bytes)).toBe(true);
    expect(got.bytes.toString()).toBe('见智');
    expect(typeof got.big).toBe('bigint');
    expect(got.big).toBe(sent.big);
    expect(types.isMap(got.nested.m)).toBe(true);
  });

  it('passes a handler error code through and hides the stack', async () => {
    const { parent, child } = pair();
    child.onRequest('fail', () => {
      const e: any = new Error('readonly period');
      e.code = 'LICENSE_READONLY';
      throw e;
    });
    child.onRequest('crash', () => { throw new TypeError('boom'); });
    const e1 = await expectRpcError(parent.request('fail'), 'LICENSE_READONLY');
    expect(e1.message).toBe('readonly period');
    const e2 = await expectRpcError(parent.request('crash'), 'RPC_HANDLER_ERROR');
    expect(e2.message).toBe('boom');
    expect(e2.stack).not.toContain('rpc-channel.spec');
  });

  it('answers unknown methods with RPC_METHOD_NOT_FOUND', async () => {
    const { parent } = pair();
    await expectRpcError(parent.request('nope'), RPC_METHOD_NOT_FOUND);
  });

  it('works in both directions on the same channel', async () => {
    const { parent, child } = pair();
    parent.onRequest('host.llm', ({ q }) => `answer:${q}`);
    child.onRequest('tools.execute', async ({ q }) => child.request('host.llm', { q }));
    await expect(parent.request('tools.execute', { q: 'hi' })).resolves.toBe('answer:hi');
  });

  it('delivers notifications and ignores unrelated IPC messages', async () => {
    const t = createMemoryTransportPair();
    const parent = new RpcChannel(t.a);
    const child = new RpcChannel(t.b);
    const got: unknown[] = [];
    child.onNotify('licenseChange', p => got.push(p));
    t.a.send({ hello: 'not rpc' } as any);
    parent.notify('licenseChange', { state: 'readonly' });
    await new Promise(r => setTimeout(r, 10));
    expect(got).toEqual([{ state: 'readonly' }]);
  });

  it('rejects params that cannot be serialized without leaving a pending entry', async () => {
    const { parent } = pair();
    await expectRpcError(parent.request('x', { fn: () => 1 }), RPC_SERIALIZE_ERROR);
    expect(parent.pendingCount()).toBe(0);
    expect(parent.closed).toBe(false);
  });

  it('returns RPC_SERIALIZE_ERROR when a handler result cannot be serialized', async () => {
    const { parent, child } = pair();
    child.onRequest('bad', () => ({ fn: () => 1 }));
    await expectRpcError(parent.request('bad'), RPC_SERIALIZE_ERROR);
  });

  it('drops a late response that arrives after the timeout', async () => {
    const { parent, child } = pair();
    child.onRequest('late', () => new Promise(r => setTimeout(() => r('late'), 80)));
    await expectRpcError(parent.request('late', {}, { timeoutMs: 20 }), RPC_TIMEOUT);
    await new Promise(r => setTimeout(r, 120));
    expect(parent.pendingCount()).toBe(0);
    await expect(parent.request('late', {}, { timeoutMs: 1000 })).resolves.toBe('late');
  });
});

describe('RpcChannel over a forked child process', () => {
  let dir: string;
  let childEntry: string;
  let child: ChildProcess | undefined;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rpc-child-'));
    childEntry = path.join(dir, 'child.js');
    // 纯 JS 的最小对端：只实现线协议，用来验证父进程侧的传输适配与 advanced 序列化
    fs.writeFileSync(childEntry, `
      process.on('message', (m) => {
        if (!m || m.$rpc !== 1 || m.kind !== 'request') return;
        if (m.method === 'echo') {
          process.send({ $rpc: 1, kind: 'response', id: m.id, result: m.params });
        } else if (m.method === 'exit') {
          process.exit(3);
        } else if (m.method === 'hang') {
          // never reply
        }
      });
    `);
  });

  afterEach(() => {
    if (child && child.exitCode === null && !child.killed) child.kill('SIGKILL');
    child = undefined;
  });

  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));

  function start(): RpcChannel {
    child = fork(childEntry, [], { serialization: 'advanced', env: { PATH: process.env.PATH ?? '' }, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
    return new RpcChannel(fromChildProcess(child), { defaultTimeoutMs: 10_000 });
  }

  it('round-trips a 10MB Buffer with its type intact', async () => {
    const rpc = start();
    const payload = { blob: Buffer.alloc(10 * 1024 * 1024, 7), at: new Date(0), n: 42n };
    const got = await rpc.request<typeof payload>('echo', payload);
    expect(Buffer.isBuffer(got.blob)).toBe(true);
    expect(got.blob.length).toBe(10 * 1024 * 1024);
    expect(got.blob[123]).toBe(7);
    expect(types.isDate(got.at)).toBe(true);
    expect(got.n).toBe(42n);
    rpc.close();
  }, 20_000);

  it('fails pending requests with APP_PROCESS_EXITED when the child process exits', async () => {
    const rpc = start();
    const hanging = rpc.request('hang', {}, { timeoutMs: 0 });
    const exiting = rpc.request('exit', {}, { timeoutMs: 0 });
    await expectRpcError(hanging, APP_PROCESS_EXITED);
    await expectRpcError(exiting, APP_PROCESS_EXITED);
    expect(rpc.closed).toBe(true);
    expect(rpc.pendingCount()).toBe(0);
  }, 20_000);
});
