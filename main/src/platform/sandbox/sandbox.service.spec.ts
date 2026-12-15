/**
 * SandboxService 与真实 runner 进程（源码方式经 ts-node 拉起，开启 Node 权限模型）的集成测试（MC16 / T-P-23）。
 */
import { ForbiddenException } from '@nestjs/common';
import { createHash } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { AppRegistryService } from '../app-store/services/app-registry.service';
import { AppAuditService } from '../app-store/services/app-audit.service';
import { AppLogService } from '../app-store/services/app-log.service';
import { SandboxService } from './sandbox.service';
import { SandboxArtifactInput, SandboxBridgeCall, SandboxError } from './sandbox.types';

jest.setTimeout(90_000);

const FIX = path.join(__dirname, '__fixtures__');
const bytesOf = (name: string) => new Uint8Array(fs.readFileSync(path.join(FIX, name)));
const digestOf = (b: Uint8Array) => `sha256:${createHash('sha256').update(b).digest('hex')}`;
const HOST = 'io.jzai.host';
const OTHER_HOST = 'io.jzai.other';
const APP = 'com.acme.orders';

const ALL_ENTRIES = Object.fromEntries(
  ['echo', 'upper', 'spin', 'grow', 'fail', 'trap', 'big', 'call', 'call-n', 'call-then-spin', 'http', 'log'].map(e => [e, {}]),
);

function artifact(file: 'bridged.wasm' | 'pure.wasm' | string, over: Partial<SandboxArtifactInput> = {}): SandboxArtifactInput {
  const bytes = bytesOf(file);
  return {
    appId: APP, version: '1.0.0', artifactId: file.replace('.wasm', ''), digest: digestOf(bytes), bytes,
    mode: file === 'pure.wasm' ? 'pure' : 'bridged',
    entries: ALL_ENTRIES,
    capabilities: file === 'pure.wasm' ? undefined : ['order.read', 'order.write', 'slow'],
    limits: { memoryMb: 16, cpuMs: 1500, timeoutMs: 4000 },
    ...over,
  };
}

function makeService(sandbox: Record<string, unknown> = {}) {
  const audit = { log: jest.fn(async () => undefined) };
  const logs = { append: jest.fn() };
  const registry = {
    findOne: async (id: string) => {
      if (id === APP) return { appId: id, manifest: { tags: [`hosted-by:${HOST}`] } };
      if (id === 'com.acme.elsewhere') return { appId: id, manifest: { tags: [`hosted-by:${OTHER_HOST}`] } };
      return null;
    },
  };
  const moduleRef = {
    get: (cls: unknown) => (cls === AppRegistryService ? registry : cls === AppAuditService ? audit : cls === AppLogService ? logs : undefined),
  };
  const db = {
    query: async (sql: string, params: unknown[]) => {
      if (sql.includes('FROM jz_users')) {
        return { rows: params[0] === 'ghost' ? [] : [{ id: params[0], name: 'u', role_id: 'user', status: params[0] === 'disabled' ? 'disabled' : 'active', permissions: [] }] };
      }
      return { rows: [] };
    },
  };
  const config = {
    getSystemConfig: () => ({
      sandbox: { enabled: true, maxInstances: 3, maxQueue: 16, defaultCpuMs: 1500, defaultTimeoutMs: 4000, defaultMemoryMb: 16, circuitThreshold: 3, circuitCooldownMs: 60_000, ...sandbox },
    }),
  };
  const svc = new SandboxService(db as any, moduleRef as any, config as any, undefined, undefined);
  const audits = () => (audit.log.mock.calls as unknown as Array<[string, string, unknown, Record<string, any>]>)
    .map(c => ({ app: c[0], action: c[1], detail: c[3] }));
  return { svc, audit, audits, logs };
}

async function rejection(p: Promise<unknown>): Promise<SandboxError> {
  try {
    await p;
  } catch (err) {
    if (err instanceof SandboxError) return err;
    throw err;
  }
  throw new Error('expected a SandboxError');
}

describe('SandboxService（MC16 / T-P-23，真实 runner）', () => {
  const t = makeService();
  let counter = 0;
  const handler = jest.fn(async (call: SandboxBridgeCall) => {
    if (call.capability === 'slow') {
      await new Promise(r => setTimeout(r, Number((call.input as any)?.ms ?? 1000)));
      return { slept: true };
    }
    if (call.capability === 'order.write') {
      counter++;
      return { written: counter };
    }
    if (call.userId === 'clerk') throw new ForbiddenException('no permission');
    return { id: (call.input as any)?.id ?? null, digest: call.digest };
  });

  beforeAll(() => t.svc.setBridgeHandler(HOST, handler));
  afterAll(async () => { await t.svc.onModuleDestroy(); });

  // T-P-23-C16
  it('C16: when disabled, prepare and invoke fail with SANDBOX_NOT_ENABLED and the runner is never started', async () => {
    const off = makeService({ enabled: false });
    expect((await rejection(off.svc.prepareArtifact(HOST, artifact('pure.wasm')))).code).toBe('SANDBOX_NOT_ENABLED');
    expect((await rejection(off.svc.invoke(HOST, 'sbx_x', { entry: 'echo', input: 1 }))).code).toBe('SANDBOX_NOT_ENABLED');
    expect(off.svc.runnerStarted()).toBe(false);
    expect(off.svc.health()).toEqual(expect.objectContaining({ enabled: false, runner: expect.objectContaining({ state: 'stopped' }) }));
  });

  // T-P-23-C03、C13（runner 尚未启动）
  it('C03/C13: forbidden imports and digest mismatches are refused in the platform process; the runner does not start', async () => {
    for (const file of ['imports-wasi-sockets.wasm', 'imports-wasi-filesystem.wasm', 'imports-wasi-environment.wasm', 'imports-unknown-host-fn.wasm']) {
      const err = await rejection(t.svc.prepareArtifact(HOST, artifact(file, { entries: { run: {} } })));
      expect(err.code).toBe('PLUGIN_IMPORT_NOT_ALLOWED');
      expect((err.detail as any).imports).toHaveLength(1);
    }
    const mismatch = await rejection(t.svc.prepareArtifact(HOST, artifact('pure.wasm', { digest: `sha256:${'0'.repeat(64)}` })));
    expect(mismatch.code).toBe('PLUGIN_DIGEST_MISMATCH');
    expect(t.svc.runnerStarted()).toBe(false);
    const rejected = t.audits().filter(a => a.action === 'sandbox_prepare_rejected');
    expect(rejected.map(a => a.detail.code)).toEqual(['PLUGIN_IMPORT_NOT_ALLOWED', 'PLUGIN_IMPORT_NOT_ALLOWED', 'PLUGIN_IMPORT_NOT_ALLOWED', 'PLUGIN_IMPORT_NOT_ALLOWED', 'PLUGIN_DIGEST_MISMATCH']);
    expect(rejected[0].detail.imports).toEqual(['wasi:sockets/tcp@0.2.0']);
  });

  it('only prepares artifacts for apps hosted by the caller', async () => {
    expect((await rejection(t.svc.prepareArtifact(HOST, artifact('pure.wasm', { appId: 'com.acme.elsewhere' })))).code).toBe('FORBIDDEN');
    expect((await rejection(t.svc.prepareArtifact(HOST, artifact('pure.wasm', { appId: 'com.unknown' })))).code).toBe('FORBIDDEN');
  });

  // 企业套件 47 T-A-06-C01：宿主以自己的应用号准备 pure 制品（发布前的试运行与插件测试）；bridged 仍须为托管应用
  it('T-A-06-C01: the host may prepare and dispose pure artifacts under its own app id; bridged ones stay refused', async () => {
    const own = await t.svc.prepareArtifact(HOST, artifact('pure.wasm', { appId: HOST, version: 'sbx-ta06' }));
    expect(own.handle).toEqual(expect.any(String));
    expect((await t.svc.invoke(HOST, own.handle, { entry: 'echo', input: { a: 1 } })).ok).toBe(true);
    expect((await t.svc.disposeVersion(HOST, HOST, 'sbx-ta06')).disposed).toBe(1);
    expect((await rejection(t.svc.prepareArtifact(HOST, artifact('bridged.wasm', { appId: HOST, version: 'sbx-ta06' })))).code).toBe('FORBIDDEN');
    // 别的宿主不能用这个宿主的应用号
    expect((await rejection(t.svc.prepareArtifact(OTHER_HOST, artifact('pure.wasm', { appId: HOST })))).code).toBe('FORBIDDEN');
  });

  // T-P-23-C02
  it('C02: prepares a pure component and returns the handle, digest and ABI version; preparing again returns the same handle', async () => {
    const input = artifact('pure.wasm');
    const a = await t.svc.prepareArtifact(HOST, input);
    expect(a).toEqual(expect.objectContaining({ handle: expect.stringMatching(/^sbx_/), digest: input.digest, abi: '1.0.0', mode: 'pure', imports: [] }));
    expect(t.svc.runnerStarted()).toBe(true);
    expect((await t.svc.prepareArtifact(HOST, input)).handle).toBe(a.handle);
    const r = await t.svc.invoke(HOST, a.handle, { entry: 'echo', input: { hello: '世界' } });
    expect(r).toEqual(expect.objectContaining({ ok: true, output: { hello: '世界' } }));
  });

  it('validates entries and input/output schemas', async () => {
    const a = await t.svc.prepareArtifact(HOST, artifact('pure.wasm', {
      artifactId: 'schema', entries: { echo: { inputSchema: { type: 'object', required: ['n'] }, outputSchema: { type: 'object', required: ['n'] } }, upper: { outputSchema: { type: 'number' } } },
    }));
    expect((await rejection(t.svc.invoke(HOST, a.handle, { entry: 'spin', input: {} }))).code).toBe('PLUGIN_ENTRY_UNKNOWN');
    expect((await rejection(t.svc.invoke(HOST, a.handle, { entry: 'echo', input: {} }))).code).toBe('PLUGIN_INPUT_INVALID');
    expect(await t.svc.invoke(HOST, a.handle, { entry: 'echo', input: { n: 1 } })).toEqual(expect.objectContaining({ ok: true, output: { n: 1 } }));
    expect(await t.svc.invoke(HOST, a.handle, { entry: 'upper', input: 'abc' })).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'PLUGIN_OUTPUT_INVALID' }) }));
  });

  // T-P-23-C04
  it('C04: loops, memory growth and long waits are stopped by fuel (CPU time), memory and wall-clock limits; the service keeps answering', async () => {
    const pure = await t.svc.prepareArtifact(HOST, artifact('pure.wasm'));
    const spin = await t.svc.invoke(HOST, pure.handle, { entry: 'spin', input: null, cpuMs: 300 });
    expect(spin).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'PLUGIN_FUEL_EXHAUSTED' }) }));
    expect(spin.cpuMs).toBeGreaterThanOrEqual(300);
    const grow = await t.svc.invoke(HOST, pure.handle, { entry: 'grow', input: null });
    expect(grow).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'PLUGIN_MEMORY_LIMIT' }) }));

    const bridged = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm'));
    // 墙钟：桥调用等待 3 秒，墙钟上限 800 毫秒
    const slow = await t.svc.invoke(HOST, bridged.handle, {
      entry: 'call', input: 'slow|{"ms":3000}', timeoutMs: 800, bridgePolicy: { capabilities: [{ id: 'slow', timeoutMs: 5000 }] },
    });
    expect(slow).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'PLUGIN_TIMEOUT' }) }));
    expect(slow.cpuMs).toBeLessThan(400);
    // 等待能力桥的时间不计入 CPU：先等 600 毫秒，再空转到 CPU 上限 300 毫秒
    const mixed = await t.svc.invoke(HOST, bridged.handle, {
      entry: 'call-then-spin', input: 'slow|{"ms":600}', cpuMs: 300, bridgePolicy: { capabilities: ['slow'] },
    });
    expect(mixed).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'PLUGIN_FUEL_EXHAUSTED' }) }));
    expect(mixed.wallMs).toBeGreaterThanOrEqual(850);

    const after = await t.svc.invoke(HOST, pure.handle, { entry: 'echo', input: 'still here' });
    expect(after).toEqual(expect.objectContaining({ ok: true, output: 'still here' }));
    expect(t.svc.health().runner.state).toBe('healthy');
  });

  it('runs bridged calls through the host handler with the real digest, and reports plugin errors and traps', async () => {
    const a = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm'));
    const ok = await t.svc.invoke(HOST, a.handle, { entry: 'call', input: 'order.read|{"id":7}', userId: 'u1', bridgePolicy: { capabilities: ['order.read'] } });
    expect(ok).toEqual(expect.objectContaining({ ok: true, bridgeCalls: 1 }));
    expect(JSON.parse(String((ok as any).output).slice(3))).toEqual({ id: 7, digest: a.digest });
    const denied = await t.svc.invoke(HOST, a.handle, { entry: 'call', input: 'order.read|{}', bridgePolicy: {} });
    expect(String((denied as any).output)).toContain('PLUGIN_CAPABILITY_NOT_GRANTED');
    const forbidden = await t.svc.invoke(HOST, a.handle, { entry: 'call', input: 'order.read|{}', userId: 'clerk', bridgePolicy: { capabilities: ['order.read'] } });
    expect(String((forbidden as any).output)).toContain('"code":"FORBIDDEN"');
    expect(await t.svc.invoke(HOST, a.handle, { entry: 'fail', input: '"bad"' })).toEqual(expect.objectContaining({
      ok: false, error: expect.objectContaining({ code: 'PLUGIN_ERROR', pluginCode: 'FIXTURE_FAILED' }),
    }));
    expect((await rejection(t.svc.invoke(HOST, a.handle, { entry: 'echo', input: 1, userId: 'disabled' }))).code).toBe('FORBIDDEN');
    const audit = t.audits().filter(x => x.action === 'sandbox_invoke' && x.detail.handle === a.handle && x.detail.userId === 'u1');
    expect(audit[0].detail).toEqual(expect.objectContaining({ ok: true, entry: 'call', digest: a.digest, bridge: expect.objectContaining({ total: 1 }) }));
    expect(JSON.stringify(audit)).not.toContain('"id":7');
  });

  it('writes plugin logs to the hosted app log with secrets masked', async () => {
    const a = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm'));
    await t.svc.invoke(HOST, a.handle, { entry: 'log', input: 'token=abcd1234secret Bearer eyJhbGciOiJIUzI1NiJ9.x' });
    await new Promise(r => setTimeout(r, 50));
    const [appId, level, message] = t.logs.append.mock.calls.at(-1) as [string, string, string];
    expect(appId).toBe(APP);
    expect(level).toBe('log');
    expect(message).toContain('token=[REDACTED]');
    expect(message).toContain('Bearer [REDACTED]');
    expect(message).not.toContain('abcd1234secret');
  });

  // T-P-23-C11
  it('C11: three invocations with the same idempotency key have one business effect and the same result', async () => {
    const a = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm'));
    counter = 0;
    const req = { entry: 'call', input: 'order.write|{"qty":1}', idempotencyKey: 'evt-1', bridgePolicy: { capabilities: ['order.write'] } };
    const [r1, r2] = await Promise.all([t.svc.invoke(HOST, a.handle, req), t.svc.invoke(HOST, a.handle, req)]);
    const r3 = await t.svc.invoke(HOST, a.handle, req);
    expect(counter).toBe(1);
    expect((r1 as any).output).toEqual((r3 as any).output);
    expect((r2 as any).output).toEqual((r3 as any).output);
    expect([r1.deduplicated, r2.deduplicated, r3.deduplicated].filter(Boolean)).toHaveLength(2);
    const other = await t.svc.invoke(HOST, a.handle, { ...req, idempotencyKey: 'evt-2' });
    expect(counter).toBe(2);
    expect(other.deduplicated).toBeUndefined();
  });

  // T-P-23-C12
  it('C12: another host cannot invoke or dispose the artifact, and the owner sees no call or audit from it', async () => {
    const a = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm'));
    const before = handler.mock.calls.length;
    const auditsBefore = t.audits().length;
    expect((await rejection(t.svc.invoke(OTHER_HOST, a.handle, { entry: 'call', input: 'order.read|{}', bridgePolicy: { capabilities: ['order.read'] } }))).code).toBe('PLUGIN_ARTIFACT_NOT_FOUND');
    expect((await rejection(t.svc.disposeArtifact(OTHER_HOST, a.handle))).code).toBe('PLUGIN_ARTIFACT_NOT_FOUND');
    expect(t.svc.listArtifacts(OTHER_HOST)).toEqual([]);
    expect(handler.mock.calls.length).toBe(before);
    expect(t.audits().length).toBe(auditsBefore);
    expect((await rejection(t.svc.disposeVersion(OTHER_HOST, APP, '1.0.0'))).code).toBe('FORBIDDEN');
  });

  it('opens the circuit after consecutive runtime failures', async () => {
    const a = await t.svc.prepareArtifact(HOST, artifact('pure.wasm', { artifactId: 'flaky' }));
    for (let i = 0; i < 3; i++) expect((await t.svc.invoke(HOST, a.handle, { entry: 'trap', input: null })).ok).toBe(false);
    const blocked = await t.svc.invoke(HOST, a.handle, { entry: 'echo', input: 1 });
    expect(blocked).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'PLUGIN_CIRCUIT_OPEN' }) }));
    expect(t.svc.health().openCircuits).toContain(a.handle);
  });

  // T-P-23-C14
  it('C14: install d1, upgrade to d2 while d1 is busy, roll back to d1, uninstall — handles, drain and cleanup', async () => {
    const d1 = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm', { artifactId: 'pack', version: '1.0.0' }));
    const d2 = await t.svc.prepareArtifact(HOST, artifact('pure.wasm', { artifactId: 'pack', version: '1.1.0' }));
    expect(d2.digest).not.toBe(d1.digest);
    // d1 上有一个进行中的调用（桥等待 700 毫秒），此时回收 1.0.0：等调用结束后才回收
    const running = t.svc.invoke(HOST, d1.handle, { entry: 'call', input: 'slow|{"ms":700}', bridgePolicy: { capabilities: ['slow'] } });
    await new Promise(r => setTimeout(r, 100));
    const started = Date.now();
    const disposed = await t.svc.disposeVersion(HOST, APP, '1.0.0');
    expect(disposed.disposed).toBeGreaterThanOrEqual(1);
    expect(Date.now() - started).toBeGreaterThanOrEqual(400);
    expect((await running).ok).toBe(true);
    expect(t.svc.listArtifacts(HOST, APP).map(a => a.version)).toEqual(['1.1.0']);
    expect((await rejection(t.svc.invoke(HOST, d1.handle, { entry: 'echo', input: 1 }))).code).toBe('PLUGIN_ARTIFACT_NOT_FOUND');
    // 回滚到 d1：重新准备得到新句柄，摘要不变
    const back = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm', { artifactId: 'pack', version: '1.0.0' }));
    expect(back.handle).not.toBe(d1.handle);
    expect(back.digest).toBe(d1.digest);
    expect((await t.svc.invoke(HOST, back.handle, { entry: 'echo', input: 'v1' })).ok).toBe(true);
    // 卸载托管应用：平台回收它的全部制品，审计保留
    await t.svc.disposeForApp(APP, 'uninstall');
    expect(t.svc.listArtifacts(HOST, APP)).toEqual([]);
    // 没有制品时 runner 停止，不常驻
    expect(t.svc.runnerStarted()).toBe(false);
    expect((await rejection(t.svc.invoke(HOST, back.handle, { entry: 'echo', input: 1 }))).code).toBe('PLUGIN_ARTIFACT_NOT_FOUND');
    const disposals = t.audits().filter(a => a.action === 'sandbox_dispose');
    expect(disposals.some(a => a.detail.reason === 'dispose_version' && a.detail.digest === d1.digest && a.detail.drained === true)).toBe(true);
    expect(disposals.some(a => a.detail.reason === 'app_uninstall' && a.detail.handle === back.handle)).toBe(true);
  });

  // T-P-23-C05
  it('C05: killing the runner fails the running call with PLUGIN_RUNTIME_EXITED; the runner restarts and idempotent calls are retried', async () => {
    const a = await t.svc.prepareArtifact(HOST, artifact('bridged.wasm', { artifactId: 'crash' }));
    const running = t.svc.invoke(HOST, a.handle, { entry: 'call', input: 'slow|{"ms":2000}', bridgePolicy: { capabilities: ['slow'] } });
    await new Promise(r => setTimeout(r, 300));
    (t.svc as any).runner.killForTest('SIGKILL');
    const r = await running;
    expect(r).toEqual(expect.objectContaining({ ok: false, error: expect.objectContaining({ code: 'PLUGIN_RUNTIME_EXITED' }) }));
    // 等待退避重启（第一次 1 秒）并重新准备制品（IPC 断开可能早于退出事件，按重启计数判断）
    const deadline = Date.now() + 20_000;
    const recovered = () => t.svc.health().runner.state === 'healthy' && t.svc.health().runner.restarts >= 1;
    while (!recovered() && Date.now() < deadline) await new Promise(r2 => setTimeout(r2, 100));
    expect(t.svc.health().runner).toEqual(expect.objectContaining({ state: 'healthy', restarts: 1 }));
    expect((await t.svc.invoke(HOST, a.handle, { entry: 'echo', input: 'after restart' })).ok).toBe(true);
    const runtime = t.audits().filter(x => x.action === 'sandbox_runtime').map(x => x.detail.event);
    expect(runtime).toEqual(expect.arrayContaining(['exited', 'restarting', 'recovered']));

    // 声明 idempotent 的调用在 runner 退出后自动重做一次
    const retried = t.svc.invoke(HOST, a.handle, { entry: 'call', input: 'slow|{"ms":800}', idempotent: true, bridgePolicy: { capabilities: ['slow'] } });
    await new Promise(r2 => setTimeout(r2, 300));
    (t.svc as any).runner.killForTest('SIGKILL');
    expect((await retried).ok).toBe(true);
  });
});
