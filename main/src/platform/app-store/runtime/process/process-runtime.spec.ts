/**
 * T-P-14：独立进程运行时接入激活链路、监管（心跳、退避重启、上限）、停止顺序与状态。
 * 以真实子进程运行夹具；退避时间在测试中缩短为 50 毫秒。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess } from 'child_process';
import { HttpException } from '@nestjs/common';
import { AppContext } from '../app-context';
import { DynamicModuleLoader } from '../dynamic-module.loader';
import { CompanionServiceManager } from '../companion-service.manager';
import { AppPoolService, parentPoolMax } from '../../services/app-pool.service';
import { AppActivationService } from '../../services/app-activation.service';
import { DynamicToolProviderRegistry } from '../../../../agent/tool-bridge/dynamic-tool-provider.registry';
import { ProcessRuntimeService } from './process-runtime.service';
import { AppProcessSpec } from './app-process-host';
import { forkAppHost, ForkAppHostOptions } from './child-launch';
import { HostContext } from './host-services';
import { ProxyModuleRef } from './proxy-module-ref';
import { restartBackoffMs } from '../supervision';

jest.setTimeout(60_000);

const FIXTURE_DIR = path.join(__dirname, '__fixtures__');
const FIXTURE_ENTRY = path.join(FIXTURE_DIR, 'fixture-app.js');
const CRASH_ENTRY = path.join(FIXTURE_DIR, 'fixture-crash.js');

let tmp: string;
beforeAll(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'proc-runtime-')); });
afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

function spec(appId: string, config: Record<string, unknown> = {}, process: AppProcessSpec['process'] = {}, entry = FIXTURE_ENTRY): AppProcessSpec {
  return {
    init: {
      appId, installDir: FIXTURE_DIR, entry, moduleName: 'FixtureModule', config,
      workspaceRoot: tmp, shortName: appId, usesPlatformTools: [], platformMethods: [], hasConnections: false,
    },
    process: { heartbeatSec: 10, shutdownGraceSec: 5, maxRestarts: 3, ...process },
  };
}

function hostContext(logs: string[]): HostContext {
  return {
    logger: { log: m => logs.push(m), warn: m => logs.push(m), error: m => logs.push(m) },
    llm: { call: async () => ({ text: '' }) },
    tools: { call: async () => null },
  };
}

interface Harness {
  runtime: ProcessRuntimeService;
  events: Array<{ appId: string; event: string; detail: Record<string, unknown> }>;
  appLogs: string[];
  children: ChildProcess[];
  overrides: { fork: (o: ForkAppHostOptions) => ChildProcess; backoffMs: (n: number) => number; stableResetMs: number };
}

function harness(): Harness {
  const events: Harness['events'] = [];
  const appLogs: string[] = [];
  const db = {
    query: async (_sql: string, params: any[]) => {
      events.push({ appId: params[0], event: params[2], detail: JSON.parse(params[3]) });
      return { rows: [] };
    },
  };
  const logBuffer = { append: (_a: string, _l: string, m: string) => appLogs.push(m) };
  const runtime = new ProcessRuntimeService(db as any, logBuffer as any);
  const children: ChildProcess[] = [];
  return {
    runtime, events, appLogs, children,
    overrides: {
      fork: o => { const c = forkAppHost(o); children.push(c); return c; },
      backoffMs: () => 50,
      stableResetMs: 60_000,
    },
  };
}

const waitFor = async (cond: () => boolean, ms = 15_000, what = 'condition') => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error(`waitFor timed out: ${what}`);
    await new Promise(r => setTimeout(r, 20));
  }
};

const exitOf = (c: ChildProcess) =>
  new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    if (c.exitCode !== null || c.signalCode !== null) resolve({ code: c.exitCode, signal: c.signalCode });
    else c.once('exit', (code, signal) => resolve({ code, signal }));
  });

async function startWith(h: Harness, s: AppProcessSpec, logs: string[]): Promise<ProxyModuleRef> {
  return h.runtime.start(s, hostContext(logs), h.overrides);
}

describe('supervision rules', () => {
  it('backs off 1s, 2s, 4s … capped at 30s (shared with companion services)', () => {
    expect([1, 2, 3, 4, 5, 6, 7].map(restartBackoffMs)).toEqual([1000, 2000, 4000, 8000, 16000, 30000, 30000]);
  });

  it('keeps the parent pool at 2 connections for process apps', () => {
    expect(parentPoolMax({ backend: { runtime: 'process' }, database: { poolMax: 20 } })).toBe(2);
    expect(parentPoolMax({ database: { poolMax: 4 } })).toBe(4);
    expect(parentPoolMax({})).toBe(3);
  });

  it('stores pool credentials for the child handshake and forgets them with the pool', async () => {
    const pools = new AppPoolService();
    await pools.createPool('a1', { host: 'h', port: 5432, database: 'd', user: 'u', password: 'p1', max: 2 });
    expect(pools.getCredentials('a1')).toEqual({ host: 'h', port: 5432, database: 'd', user: 'u', password: 'p1' });
    await pools.createPool('a1', { host: 'h', port: 5432, database: 'd', user: 'u', password: 'p2', max: 2 });
    expect(pools.getCredentials('a1')?.password).toBe('p2');
    await pools.destroyPool('a1');
    expect(pools.getCredentials('a1')).toBeUndefined();
  });

  it('merges backend process health into the companion guard used by invoke and ToolBridge', () => {
    const source = {
      isDegraded: (id: string) => (id === 'x' ? { degraded: true, reason: '后端进程不可用' } : { degraded: false }),
      listStatus: (id: string) => (id === 'x' ? [{ serviceId: 'backend', runtime: 'process' as const, status: 'degraded' as const, restarts: 1 }] : []),
    };
    const manager = new CompanionServiceManager({} as any, { append: jest.fn() } as any, source);
    expect(manager.isDegraded('x')).toEqual({ degraded: true, reason: '后端进程不可用' });
    expect(manager.isDegraded('y')).toEqual({ degraded: false });
    expect(manager.listServices('x')[0]).toMatchObject({ serviceId: 'backend', status: 'degraded' });
  });
});

describe('ProcessRuntimeService (T-P-14)', () => {
  // 对应 T-P-14-C04（E1 级）：拉起、状态、工具与 invoke
  it('starts a healthy child, reports pid and serves tools and invoke', async () => {
    const h = harness();
    const logs: string[] = [];
    const ref = await startWith(h, spec('io.jzai.p1'), logs);
    const [status] = h.runtime.listStatus('io.jzai.p1');
    expect(status).toMatchObject({ serviceId: 'backend', runtime: 'process', status: 'healthy', restarts: 0 });
    expect(status.pid).toBe(h.children[0].pid);
    const tools = await ref.toolProviders[0].createTools({ userId: 'u1' });
    await expect(tools.find(t => t.name === 'fx_echo')!.execute('c', { text: 'ok' })).resolves.toEqual({ content: [{ type: 'text', text: 'ok' }] });
    await expect(ref.controllers.Fx.pid({}, {})).resolves.toBe(h.children[0].pid);
    await h.runtime.stop('io.jzai.p1', 'shutdown');
    expect(h.runtime.has('io.jzai.p1')).toBe(false);
  });

  // 对应 T-P-14-C05（E1 级）
  it('degrades on kill -9, restarts with backoff, re-activates and keeps the same proxies working', async () => {
    const h = harness();
    const logs: string[] = [];
    const ref = await startWith(h, spec('io.jzai.p2'), logs);
    await ref.onActivate!();
    const tools = await ref.toolProviders[0].createTools({ userId: 'u1' });
    const firstPid = h.children[0].pid;

    h.children[0].kill('SIGKILL');
    await waitFor(() => h.runtime.isDegraded('io.jzai.p2').degraded, 5000, 'degraded');
    expect(h.runtime.isDegraded('io.jzai.p2').reason).toContain('signal=SIGKILL');

    await waitFor(() => h.runtime.listStatus('io.jzai.p2')[0]?.status === 'healthy', 15_000, 'recovered');
    expect(h.children).toHaveLength(2);
    expect(h.runtime.listStatus('io.jzai.p2')[0].pid).not.toBe(firstPid);
    // 已创建的工具实例句柄在新进程中不存在：代理按同一上下文重建后执行
    await expect(tools.find(t => t.name === 'fx_echo')!.execute('c', { text: 'again' })).resolves.toEqual({ content: [{ type: 'text', text: 'again' }] });
    await expect(ref.controllers.Fx.pid({}, {})).resolves.toBe(h.children[1].pid);
    expect(logs.filter(m => m === 'activated 1')).toHaveLength(2); // 初次与重启后各一次
    expect(h.events.map(e => e.event)).toEqual(expect.arrayContaining(['exited', 'restarting', 'recovered']));
    await h.runtime.stop('io.jzai.p2', 'shutdown');
  });

  it('rejects invoke with 503 while the child is restarting', async () => {
    const h = harness();
    h.overrides.backoffMs = () => 800; // 拉长降级窗口，便于在重启前调用
    const ref = await startWith(h, spec('io.jzai.p3'), []);
    h.children[0].kill('SIGKILL');
    await waitFor(() => h.runtime.isDegraded('io.jzai.p3').degraded, 5000, 'degraded');
    const err = await ref.controllers.Fx.pid({}, {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HttpException);
    expect((err as HttpException).getStatus()).toBe(503);
    await waitFor(() => h.runtime.listStatus('io.jzai.p3')[0]?.status === 'healthy', 15_000, 'recovered');
    await h.runtime.stop('io.jzai.p3', 'shutdown');
  });

  // 对应 T-P-14-C06（E1 级）
  it('stays degraded after maxRestarts when every restart crashes and records restart_exhausted', async () => {
    const h = harness();
    const marker = path.join(tmp, `crash-${Date.now()}`);
    await startWith(h, spec('io.jzai.p4', { crashMarker: marker }, { maxRestarts: 2 }), []);
    fs.writeFileSync(marker, '1');
    h.children[0].kill('SIGKILL');
    await waitFor(() => h.events.some(e => e.event === 'restart_exhausted'), 20_000, 'restart_exhausted');
    expect(h.runtime.isDegraded('io.jzai.p4').degraded).toBe(true);
    expect(h.events.filter(e => e.event === 'restart_failed')).toHaveLength(2);
    expect(h.runtime.listStatus('io.jzai.p4')[0]).toMatchObject({ status: 'degraded', restarts: 3 });
    await h.runtime.stop('io.jzai.p4', 'uninstall');
    expect(h.children.every(c => c.exitCode !== null || c.signalCode !== null)).toBe(true);
  });

  it('fails activation when the child crashes during the first init', async () => {
    const h = harness();
    await expect(startWith(h, spec('io.jzai.p5', {}, {}, CRASH_ENTRY), [])).rejects.toMatchObject({ code: 'APP_PROCESS_EXITED' });
    expect(h.runtime.has('io.jzai.p5')).toBe(false);
  });

  // 对应 T-P-14-C10（E1 级）：宽限期内正常退出
  it('waits for onDeactivate within the grace period, then the child exits by itself', async () => {
    const h = harness();
    const logs: string[] = [];
    await startWith(h, spec('io.jzai.p6', { deactivateDelayMs: 300 }, { shutdownGraceSec: 3 }), logs);
    const exit = exitOf(h.children[0]);
    await h.runtime.stop('io.jzai.p6', 'upgrade');
    expect(await exit).toEqual({ code: 0, signal: null });
    expect(logs).toContain('deactivated upgrade');
    expect(h.events.map(e => e.event)).toContain('stopped');
  });

  // 对应 T-P-14-C10（E1 级）：超过宽限期发 SIGTERM
  it('sends SIGTERM when onDeactivate exceeds shutdownGraceSec', async () => {
    const h = harness();
    const logs: string[] = [];
    await startWith(h, spec('io.jzai.p7', { deactivateDelayMs: 20_000 }, { shutdownGraceSec: 1 }), logs);
    const exit = exitOf(h.children[0]);
    const started = Date.now();
    await h.runtime.stop('io.jzai.p7', 'uninstall');
    expect(await exit).toEqual({ code: null, signal: 'SIGTERM' });
    expect(Date.now() - started).toBeLessThan(8000);
    expect(logs).not.toContain('deactivated uninstall');
    expect(h.appLogs.some(m => m.includes('SIGTERM'))).toBe(true);
  });

  it('kills a hung child after two missed heartbeats and restarts it', async () => {
    const h = harness();
    const ref = await startWith(h, spec('io.jzai.p8', {}, { heartbeatSec: 1 }), []);
    const blocked = ref.controllers.Fx.block({ ms: 10_000 }, {}).catch((e: unknown) => e);
    await waitFor(() => h.events.some(e => e.event === 'hung'), 10_000, 'hung');
    const blockedErr = await blocked;
    expect((blockedErr as HttpException).getStatus()).toBe(503);
    await waitFor(() => h.runtime.listStatus('io.jzai.p8')[0]?.status === 'healthy' && h.children.length === 2, 15_000, 'recovered');
    expect(h.children[0].signalCode).toBe('SIGKILL');
    await h.runtime.stop('io.jzai.p8', 'shutdown');
  });

  it('records rss from heartbeats', async () => {
    const h = harness();
    await startWith(h, spec('io.jzai.p9', {}, { heartbeatSec: 1 }), []);
    await waitFor(() => (h.runtime.listStatus('io.jzai.p9')[0]?.rssMb ?? 0) > 0, 5000, 'rss');
    await h.runtime.stop('io.jzai.p9', 'shutdown');
  });
});

// 性能基线（T-P-14-C12 的 E1 部分）：APP_PROCESS_PERF=1 时运行，结果写入任务执行记录与 31 F1
(process.env.APP_PROCESS_PERF ? describe : describe.skip)('performance baseline', () => {
  it('measures cross-process call latency and child RSS', async () => {
    const h = harness();
    const ref = await startWith(h, spec('io.jzai.perf', {}, { heartbeatSec: 1 }), []);
    const tools = await ref.toolProviders[0].createTools({ userId: 'u1' });
    const echo = tools.find(t => t.name === 'fx_echo')!;
    const pct = (xs: number[], p: number) => xs.slice().sort((a, b) => a - b)[Math.floor(xs.length * p)];
    const measure = async (fn: () => Promise<unknown>) => {
      for (let i = 0; i < 50; i++) await fn();
      const xs: number[] = [];
      for (let i = 0; i < 1000; i++) { const t = process.hrtime.bigint(); await fn(); xs.push(Number(process.hrtime.bigint() - t) / 1e6); }
      return { p50: +pct(xs, 0.5).toFixed(3), p95: +pct(xs, 0.95).toFixed(3) };
    };
    const tool = await measure(() => echo.execute('c', { text: 'x' }));
    const invoke = await measure(() => ref.controllers.Fx.nul({}, {}));
    await waitFor(() => (h.runtime.listStatus('io.jzai.perf')[0]?.rssMb ?? 0) > 0, 5000, 'rss');
    const rss = h.runtime.listStatus('io.jzai.perf')[0].rssMb;
    // eslint-disable-next-line no-console
    console.log(`PERF tool p50=${tool.p50}ms p95=${tool.p95}ms invoke p50=${invoke.p50}ms p95=${invoke.p95}ms childRss=${rss}MB`);
    await h.runtime.stop('io.jzai.perf', 'shutdown');
  });
});

describe('DynamicModuleLoader with runtime process (T-P-14)', () => {
  // 对应 T-P-14-C08（E1 级）：卸载后无残留进程
  it('loads through the process runtime and unload stops the child without requiring a restart', async () => {
    const h = harness();
    const loader = new DynamicModuleLoader(h.runtime);
    const ctx = new AppContext('io.jzai.l1', undefined, { pools: new AppPoolService(), logBuffer: { append: jest.fn() } as any });
    // 通过 runtime 的 start 走默认 fork；用 overrides 观察子进程
    const start = h.runtime.start.bind(h.runtime);
    jest.spyOn(h.runtime, 'start').mockImplementation((s, host) => start(s, host, h.overrides));
    const loaded = await loader.load('io.jzai.l1', FIXTURE_ENTRY, 'FixtureModule', ctx, { runtime: 'process', process: spec('io.jzai.l1') });
    expect(loaded.runtime).toBe('process');
    expect(loader.getRuntime('io.jzai.l1')).toBe('process');
    const exit = exitOf(h.children[0]);
    await expect(loader.unload('io.jzai.l1', 'uninstall')).resolves.toEqual({ requiresRestart: false });
    expect((await exit).code).toBe(0);
    expect(loader.isLoaded('io.jzai.l1')).toBe(false);
    expect(h.runtime.has('io.jzai.l1')).toBe(false);
  });

  it('stops every child on module destroy (main shutdown)', async () => {
    const h = harness();
    const loader = new DynamicModuleLoader(h.runtime);
    const start = h.runtime.start.bind(h.runtime);
    jest.spyOn(h.runtime, 'start').mockImplementation((s, host) => start(s, host, h.overrides));
    const ctx = (id: string) => new AppContext(id, undefined, { pools: new AppPoolService() });
    await loader.load('io.jzai.l2', FIXTURE_ENTRY, 'FixtureModule', ctx('io.jzai.l2'), { runtime: 'process', process: spec('io.jzai.l2') });
    await loader.load('io.jzai.l3', FIXTURE_ENTRY, 'FixtureModule', ctx('io.jzai.l3'), { runtime: 'process', process: spec('io.jzai.l3') });
    const exits = h.children.map(exitOf);
    await loader.onModuleDestroy();
    expect((await Promise.all(exits)).map(e => e.code)).toEqual([0, 0]);
  });

  it('refuses runtime process when the process runtime is not wired', async () => {
    const loader = new DynamicModuleLoader();
    await expect(loader.load('x', FIXTURE_ENTRY, 'FixtureModule', {} as any, { runtime: 'process', process: spec('x') }))
      .rejects.toThrow('Process runtime is not available');
  });
});

describe('AppActivationService.loadBackend for process apps (T-P-14)', () => {
  afterEach(() => { delete (global as any).nestApp; });

  // T-P-14-C03
  it('registers the proxy tool provider before sending activate', async () => {
    const h = harness();
    const registry = new DynamicToolProviderRegistry();
    (global as any).nestApp = {
      get: (cls: unknown) => {
        if (cls === DynamicToolProviderRegistry) return registry;
        throw new Error('not provided');
      },
    };
    const ownerAtActivate: Array<string | undefined> = [];
    const logBuffer = {
      append: (_app: string, _level: string, message: string) => {
        if (message === 'activated 1') ownerAtActivate.push(registry.getOwnerApp('fx_echo'));
      },
      read: () => [],
    };
    const loader = new DynamicModuleLoader(h.runtime);
    const start = h.runtime.start.bind(h.runtime);
    jest.spyOn(h.runtime, 'start').mockImplementation((s, host) => start(s, host, h.overrides));
    const pools = new AppPoolService();
    const service = new AppActivationService(
      { findOne: async () => ({ shortName: 'fxproc', config: { k: 'v' } }) } as any,
      pools,
      {} as any,
      loader,
      {} as any,
      { getRoot: () => tmp } as any,
      {} as any,
      logBuffer as any,
      { buildFacade: () => undefined } as any,
      {} as any,
    );
    const manifest: any = {
      appId: 'io.jzai.act', shortName: 'fxproc', version: '1.0.0',
      backend: {
        entry: '__fixtures__/fixture-app.js', module: 'FixtureModule', runtime: 'process',
        process: { heartbeatSec: 10, shutdownGraceSec: 5 },
        toolProviders: [{ class: 'FixtureTools', toolIds: ['fx_echo'] }],
      },
    };
    await (service as any).loadBackend('io.jzai.act', FIXTURE_DIR, { ...manifest, backend: { ...manifest.backend, entry: 'fixture-app.js' } });
    expect(ownerAtActivate).toEqual(['io.jzai.act']);
    expect(loader.getRuntime('io.jzai.act')).toBe('process');
    const initArgs = (h.runtime.start as jest.Mock).mock.calls[0][0] as AppProcessSpec;
    expect(initArgs.init).toMatchObject({ appId: 'io.jzai.act', shortName: 'fxproc', config: { k: 'v' }, workspaceRoot: tmp, moduleName: 'FixtureModule' });
    expect(initArgs.init.db).toBeUndefined();
    await loader.unload('io.jzai.act', 'shutdown');
  });
});
