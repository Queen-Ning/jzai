/**
 * T-P-13：独立进程运行时的子进程入口、代理与回调。
 *
 * 大部分用例 fork 真实子进程（源码方式经 ts-node 加载入口），与同进程运行（DynamicModuleLoader +
 * AppContext）加载同一份夹具后逐项比对。数据库用例只在设置 APP_PROCESS_TEST_DATABASE_URL 时运行。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ChildProcess } from 'child_process';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { AppContext } from '../app-context';
import { DynamicModuleLoader } from '../dynamic-module.loader';
import { createUserPrincipal } from '../invocation-principal';
import { AppPoolService } from '../../services/app-pool.service';
import { classifyError } from '../../../../agent/tool-bridge/tool-error';
import type { AppConnectionClient, ToolInstance, ToolProvider } from '../../../../agent/tool-bridge/tool-provider.interface';
import { APP_PROCESS_EXITED, RPC_CANCELLED, RpcChannel, createMemoryTransportPair, fromChildProcess } from './rpc-channel';
import { buildChildEnv, forkAppHost } from './child-launch';
import { HostCallbackRegistry, HostContext, hostContextFromAppContext, registerHostServices } from './host-services';
import { createProxyModuleRef, ProxyModuleRef } from './proxy-module-ref';
import { CHILD_METHODS, HOST_METHODS, INVOCATION_EXPIRED, InitParams, ReadyResult, listPlatformMethods } from './protocol';
import { ChildAppHost, TOOL_HANDLE_TTL_MS } from './child/app-host';

const APP_ID = 'io.jzai.fixture';
const FIXTURE_DIR = path.join(__dirname, '__fixtures__');
const FIXTURE_ENTRY = path.join(FIXTURE_DIR, 'fixture-app.js');
const DB_URL = process.env.APP_PROCESS_TEST_DATABASE_URL;

jest.setTimeout(60_000);

const principal = createUserPrincipal(
  { id: 'u1', roleId: 'r1', permissions: ['es:use'], departmentIds: ['d1'] },
  'http:test',
);

let wsRoot: string;
beforeAll(() => {
  wsRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'app-process-ws-'));
});
afterAll(() => fs.rmSync(wsRoot, { recursive: true, force: true }));

// ── shared fakes: the same objects back both runtimes ──

const fakeConnections: AppConnectionClient = Object.freeze({
  listBindings: async () => [{ id: 'b1', kind: 'http' }],
  describe: async (id: string) => ({ id }),
  invoke: async (id: string, p: unknown) => ({ id, p }),
});

const fakePlatform: any = {
  listPlatformTools: async () => [{ id: 'generate_pdf', source: 'builtin' }],
  market: { websiteUrl: async () => 'https://example.test' },
};

function dbOptions(): InitParams['db'] | undefined {
  if (!DB_URL) return undefined;
  const u = new URL(DB_URL);
  return {
    host: u.hostname,
    port: Number(u.port || 5432),
    database: u.pathname.slice(1),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
    max: 2,
  };
}

function makeAppContext(pools: AppPoolService): AppContext {
  return new AppContext(APP_ID, undefined, {
    pools,
    config: { k: 'v', nested: { n: 1 } },
    workspace: { getRoot: () => wsRoot } as any,
    shortName: 'fx',
    usesPlatformTools: ['generate_pdf'],
    toolExecutor: async (id, params) => ({ executed: id, params }),
    connections: fakeConnections,
    platform: fakePlatform,
  });
}

/** 与 app-store.controller.ts invokeHandler 相同的 invocation 构造方式 */
function makeInvocation(calls: Array<{ name: string; principal: unknown }>) {
  const allowed = new Set(['generate_pdf']);
  return Object.freeze({
    appId: APP_ID,
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    principal,
    userId: principal.userId,
    roleIds: principal.roleIds,
    permissions: principal.permissions,
    tools: Object.freeze({
      call: async (name: string, params: unknown) => {
        if (!allowed.has(name)) throw new ForbiddenException(`Platform tool ${name} is not declared for app ${APP_ID}`);
        calls.push({ name, principal });
        return { pdf: true, params };
      },
    }),
    connections: fakeConnections,
  });
}

/** Nest 对控制器返回值与异常的处理（只取与比对相关的部分） */
async function renderHttp(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    const result = await fn();
    if (result === undefined || result === null || typeof result !== 'object') return { ok: result };
    return { ok: JSON.parse(JSON.stringify(result)) };
  } catch (err) {
    if (err instanceof HttpException) return { status: err.getStatus(), body: err.getResponse() };
    return { status: 500, body: { statusCode: 500, message: 'Internal server error' } };
  }
}

/** ToolBridge.wrapWithSafety 对工具结果与异常的处理（只取与比对相关的部分） */
async function renderTool(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    return { ok: await fn() };
  } catch (err: any) {
    return { error: classifyError(err), name: err?.name, message: err?.message, code: err?.code };
  }
}

interface InProcess {
  provider: ToolProvider;
  controllers: Record<string, any>;
  stop(): Promise<void>;
}

async function startInProcess(): Promise<InProcess> {
  const pools = new AppPoolService();
  const db = dbOptions();
  if (db) await pools.createPool(APP_ID, db);
  const loader = new DynamicModuleLoader();
  const loaded = await loader.load(APP_ID, FIXTURE_ENTRY, 'FixtureModule', makeAppContext(pools));
  const ref = loaded.moduleRef as any;
  return {
    provider: ref.toolProviders[0],
    controllers: ref.controllers,
    stop: async () => {
      await loader.unload(APP_ID, 'shutdown');
      await pools.destroyAll();
    },
  };
}

interface ChildRun {
  child: ChildProcess;
  rpc: RpcChannel;
  registry: HostCallbackRegistry;
  ready: ReadyResult;
  moduleRef: ProxyModuleRef;
  logs: Array<[string, string]>;
  fatals: Array<{ kind?: string; message?: string }>;
  exited: Promise<number | null>;
  stop(): Promise<void>;
}

async function startChild(options: { envSource?: NodeJS.ProcessEnv } = {}): Promise<ChildRun> {
  const child = forkAppHost({ cwd: FIXTURE_DIR, stdio: 'pipe', envSource: options.envSource });
  let stderr = '';
  child.stderr?.on('data', d => { stderr += String(d); });
  const exited = new Promise<number | null>(resolve => child.once('exit', code => resolve(code)));
  const rpc = new RpcChannel(fromChildProcess(child), { defaultTimeoutMs: 30_000 });
  const registry = new HostCallbackRegistry();
  const logs: Array<[string, string]> = [];
  const fatals: Array<{ kind?: string; message?: string }> = [];
  const pools = new AppPoolService();
  const host: HostContext = {
    ...hostContextFromAppContext(makeAppContext(pools)),
    logger: {
      log: m => logs.push(['log', m]),
      warn: m => logs.push(['warn', m]),
      error: m => logs.push(['error', m]),
    },
    // 模型调用用桩代替 ModelRouter：本任务验证的是子进程回调父进程的链路
    llm: { call: async opts => ({ text: `llm:${opts.prompt}` }) },
  };
  registerHostServices(rpc, { appId: APP_ID, host, registry, onFatal: f => fatals.push(f) });
  const init: InitParams = {
    appId: APP_ID,
    installDir: FIXTURE_DIR,
    entry: FIXTURE_ENTRY,
    moduleName: 'FixtureModule',
    config: { k: 'v', nested: { n: 1 } },
    db: dbOptions(),
    workspaceRoot: wsRoot,
    shortName: 'fx',
    usesPlatformTools: ['generate_pdf'],
    platformMethods: listPlatformMethods(host.platform),
    hasConnections: !!host.connections,
  };
  let ready: ReadyResult;
  try {
    ready = await rpc.request<ReadyResult>(CHILD_METHODS.init, init, { timeoutMs: 60_000 });
  } catch (err: any) {
    child.kill('SIGKILL');
    throw new Error(`child init failed: ${err.message}\n${stderr}`);
  }
  const moduleRef = createProxyModuleRef(rpc, ready, registry, { appId: APP_ID });
  return {
    child, rpc, registry, ready, moduleRef, logs, fatals, exited,
    stop: async () => {
      if (child.exitCode === null && child.signalCode === null) {
        await moduleRef.onDeactivate('shutdown').catch(() => undefined);
        await Promise.race([exited, new Promise(r => setTimeout(r, 3000))]);
        if (child.exitCode === null) child.kill('SIGKILL');
      }
      rpc.close();
    },
  };
}

function toolByName(tools: ToolInstance[], name: string): ToolInstance {
  const found = tools.find(t => t.name === name);
  if (!found) throw new Error(`tool ${name} not found`);
  return found;
}

const waitFor = async (cond: () => boolean, ms = 3000) => {
  const start = Date.now();
  while (!cond()) {
    if (Date.now() - start > ms) throw new Error('waitFor timed out');
    await new Promise(r => setTimeout(r, 10));
  }
};

describe('independent process runtime over a forked child (T-P-13)', () => {
  let inProc: InProcess;
  let run: ChildRun;

  beforeAll(async () => {
    inProc = await startInProcess();
    run = await startChild();
  });

  afterAll(async () => {
    await run?.stop();
    await inProc?.stop();
  });

  it('reports the same providers, catalog and token limits as the in-process module', () => {
    const proxy = run.moduleRef.toolProviders[0];
    expect(proxy.toolIds).toEqual(inProc.provider.toolIds);
    expect(proxy.tokenLimits).toEqual(inProc.provider.tokenLimits);
    expect(proxy.getCatalog()).toEqual(inProc.provider.getCatalog());
    expect(Object.keys(run.moduleRef.controllers)).toEqual(['Fx']);
    expect(run.ready.hooks).toEqual({ onActivate: true, onDeactivate: true, onLicenseChange: true });
  });

  // T-P-13-C05
  it('creates and executes fx_echo through ProxyToolProvider with the in-process result', async () => {
    const ctx = { principal, userId: 'u1', appId: APP_ID };
    const proxied = await run.moduleRef.toolProviders[0].createTools(ctx);
    const local = await inProc.provider.createTools({ ...ctx, piAi: undefined });
    const a = await toolByName(proxied, 'fx_echo').execute('call-1', { text: 'hi' });
    const b = await toolByName(local, 'fx_echo').execute('call-1', { text: 'hi' });
    expect(a).toEqual({ content: [{ type: 'text', text: 'hi' }] });
    expect(a).toEqual(b);
    const echo = toolByName(proxied, 'fx_echo');
    expect(echo.label).toBe('Echo');
    expect(echo.parameters).toEqual({ type: 'object', properties: { text: { type: 'string' } } });
    expect(toolByName(proxied, 'fx_ctx').confirm).toBe(true);
  });

  it('passes the tool context snapshot and loads pi-ai for ctx.piAi in the child', async () => {
    const tools = await run.moduleRef.toolProviders[0].createTools({ principal, userId: 'u1', appId: APP_ID, connections: fakeConnections });
    const out: any = await toolByName(tools, 'fx_ctx').execute('c', {});
    expect(JSON.parse(out.content[0].text)).toEqual({
      userId: 'u1', principalType: 'user', appId: APP_ID, hasPiAi: true, hasConnections: true,
    });
    const conn: any = await toolByName(tools, 'fx_conn').execute('c', {});
    expect(conn.details).toEqual([{ id: 'b1', kind: 'http' }]);
  });

  it('forwards onUpdate progress and releases the update handle', async () => {
    const tools = await run.moduleRef.toolProviders[0].createTools({ principal });
    const updates: unknown[] = [];
    const out = await toolByName(tools, 'fx_update').execute('u', {}, undefined, (u: unknown) => updates.push(u));
    expect(out).toEqual({ content: [{ type: 'text', text: 'done' }] });
    await waitFor(() => updates.length === 2);
    expect(updates).toEqual([{ step: 1 }, { step: 2 }]);
    expect(run.registry.sizes().updates).toBe(0);
  });

  it('cancels a running tool when the abort signal fires and the child sees the abort', async () => {
    const tools = await run.moduleRef.toolProviders[0].createTools({ principal });
    const controller = new AbortController();
    const p = toolByName(tools, 'fx_slow').execute('s', {}, controller.signal);
    setTimeout(() => controller.abort(), 100);
    await expect(p).rejects.toMatchObject({ code: RPC_CANCELLED });
    await waitFor(() => run.logs.some(([, m]) => m === 'fx_slow aborted'));
  });

  // T-P-13-C07
  it('runs invocation.tools.call in the parent with the caller principal and rejects undeclared tools the same way', async () => {
    const calls: Array<{ name: string; principal: unknown }> = [];
    const inv = makeInvocation(calls);
    const result = await run.moduleRef.controllers.Fx.callTool({ name: 'generate_pdf', params: { x: 1 } }, inv);
    expect(result).toEqual({ pdf: true, params: { x: 1 } });
    expect(calls).toHaveLength(1);
    expect(calls[0].principal).toBe(principal); // 父进程自己的主体对象，不是子进程传回的副本
    expect(run.registry.sizes().invocations).toBe(0);

    const inProcCalls: typeof calls = [];
    const viaChild = await renderHttp(() => run.moduleRef.controllers.Fx.callTool({ name: 'export_excel' }, makeInvocation([])));
    const local = await renderHttp(() => inProc.controllers.Fx.callTool({ name: 'export_excel' }, makeInvocation(inProcCalls)));
    expect(viaChild).toEqual({ status: 403, body: { message: `Platform tool export_excel is not declared for app ${APP_ID}`, error: 'Forbidden', statusCode: 403 } });
    expect(viaChild).toEqual(local);

    const caught = await run.moduleRef.controllers.Fx.callToolCatch({ name: 'export_excel' }, makeInvocation([]));
    const caughtLocal = await inProc.controllers.Fx.callToolCatch({ name: 'export_excel' }, makeInvocation([]));
    expect(caught).toEqual(caughtLocal);
  });

  // T-P-13-C08
  it('routes ctx.llm.call from the child to the parent host context', async () => {
    const tools = await run.moduleRef.toolProviders[0].createTools({ principal });
    const out = await toolByName(tools, 'fx_llm').execute('l', { text: 'hello' });
    expect(out).toEqual({ content: [{ type: 'text', text: 'llm:hello' }] });
  });

  it('runs the activate hook on request and delivers license changes', async () => {
    await run.moduleRef.onActivate!();
    run.moduleRef.onLicenseChange({ state: 'readonly' });
    await waitFor(() => run.logs.some(([, m]) => m === 'activated 1'));
    // MC11：钩子收到状态字符串；载荷中的完整状态写入 ctx.license
    await waitFor(() => run.logs.some(([, m]) => m === 'license "readonly"'));
  });

  // T-P-18（MC11）：子进程内 ctx.license 跟随 licenseChange，invocation.license 按本次调用透传
  it('keeps ctx.license in step with license changes and passes invocation.license per call', async () => {
    const until = '2026-12-31T00:00:00.000Z';
    run.moduleRef.onLicenseChange({ state: 'readonly', readonlyUntil: until });
    const inv = { ...makeInvocation([]), license: { state: 'readonly', readonlyUntil: until } };
    await waitFor(() => run.logs.filter(([, m]) => m === 'license "readonly"').length >= 2);
    await expect(run.moduleRef.controllers.Fx.license({}, inv)).resolves.toEqual({
      ctx: { state: 'readonly', readonlyUntil: until },
      invocation: { state: 'readonly', readonlyUntil: until },
    });

    run.moduleRef.onLicenseChange({ state: 'valid', readonlyUntil: null });
    await waitFor(() => run.logs.some(([, m]) => m === 'license "valid"'));
    // 旧父进程不带 invocation.license 时，子进程回退到 ctx.license
    await expect(run.moduleRef.controllers.Fx.license({}, makeInvocation([]))).resolves.toEqual({
      ctx: { state: 'valid', readonlyUntil: null },
      invocation: { state: 'valid', readonlyUntil: null },
    });
  });

  // T-P-13-C09：同一夹具在两种运行方式下的契约用例
  describe('contract: same results as the in-process runtime', () => {
    const toolCases: Array<[string, unknown]> = [
      ['fx_echo', { text: 'a' }],
      ['fx_json', { text: 'b' }],
      ['fx_update', {}],
      ['fx_fail', {}],
      ['fx_fail_code', {}],
      ['fx_fail_status', {}],
      ['fx_platform_tool', { text: 'generate_pdf' }],
      ['fx_platform_tool', { text: 'shell' }],
    ];
    it.each(toolCases)('tool %s %j', async (name, args) => {
      const ctx = { principal, userId: 'u1', appId: APP_ID };
      const proxied = toolByName(await run.moduleRef.toolProviders[0].createTools(ctx), name);
      const local = toolByName(await inProc.provider.createTools(ctx), name);
      const a = await renderTool(() => proxied.execute('id', args));
      const b = await renderTool(() => local.execute('id', args));
      expect(a).toEqual(b);
    });

    const controllerCases: string[] = [
      'echo', 'dates', 'withToJson', 'nothing', 'nul', 'text', 'num', 'bool', 'array', 'buffer',
      'fail', 'failCode', 'failUpperCode', 'failStatusPlain', 'conn', 'platform', 'platformNested',
      'config', 'workspace', 'escape', 'noPlatformTool', 'appConnections', 'log',
      ...(DB_URL ? ['queryShape'] : ['noPool']),
    ];
    it.each(controllerCases)('controller Fx.%s', async method => {
      const body = { q: 1 };
      const a = await renderHttp(() => run.moduleRef.controllers.Fx[method](body, makeInvocation([])));
      const b = await renderHttp(() => inProc.controllers.Fx[method](body, makeInvocation([])));
      expect(a).toEqual(b);
    });

    it('keeps the raw error fields that callers inspect', async () => {
      const raw = async (fn: () => Promise<unknown>) => {
        try { await fn(); return null; } catch (e: any) { return { name: e.name, message: e.message, code: e.code, status: e.status }; }
      };
      for (const m of ['fail', 'failCode', 'failUpperCode', 'failStatusPlain']) {
        const a = await raw(() => run.moduleRef.controllers.Fx[m]({}, makeInvocation([])));
        const b = await raw(() => inProc.controllers.Fx[m]({}, makeInvocation([])));
        expect(a).toEqual(b);
      }
    });
  });

  // T-P-13-C06
  (DB_URL ? it : it.skip)('rolls back a transaction locally in the child', async () => {
    const table = `tp13_tx_${Date.now()}`;
    const pools = new AppPoolService();
    await pools.createPool('admin', dbOptions()!);
    const admin = pools.getPool('admin');
    await admin.query(`create table ${table} (v int)`);
    try {
      await expect(run.moduleRef.controllers.Fx.txFail({ table }, makeInvocation([]))).rejects.toThrow('tx boom');
      await expect(run.moduleRef.controllers.Fx.count({ table }, makeInvocation([]))).resolves.toBe(0);
      const { rows } = await admin.query(`select count(*)::int as n from ${table}`);
      expect(rows[0].n).toBe(0);
    } finally {
      await admin.query(`drop table if exists ${table}`);
      await pools.destroyAll();
    }
  });
});

describe('child process lifecycle and isolation (T-P-13)', () => {
  // T-P-13-C10
  it('does not pass platform secrets into the child environment', async () => {
    const envSource = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: 'zh_CN.UTF-8',
      NODE_ENV: 'test',
      DATABASE_URL: 'postgres://secret@db/jianzhi',
      JWT_SECRET: 'jwt-secret',
      APP_PACKAGE_PRIVATE_KEY: 'key',
      OPENAI_API_KEY: 'sk-test',
      PG_PASSWORD: 'pw',
    };
    const run = await startChild({ envSource });
    try {
      const tools = await run.moduleRef.toolProviders[0].createTools({ principal });
      const out: any = await toolByName(tools, 'fx_env').execute('e', {});
      const keys: string[] = JSON.parse(out.content[0].text);
      for (const secret of ['DATABASE_URL', 'JWT_SECRET', 'APP_PACKAGE_PRIVATE_KEY', 'OPENAI_API_KEY', 'PG_PASSWORD']) {
        expect(keys).not.toContain(secret);
      }
      expect(keys).toEqual(expect.arrayContaining(['PATH', 'HOME', 'LANG', 'NODE_ENV']));
    } finally {
      await run.stop();
    }
  });

  it('builds the child environment from the allowlist only', () => {
    const env = buildChildEnv({ PATH: '/bin', DATABASE_URL: 'x', JWT_SECRET: 'y', TZ: 'Asia/Shanghai' }, { TS_NODE_PROJECT: '/p' });
    expect(env).toEqual({ PATH: '/bin', TZ: 'Asia/Shanghai', TS_NODE_PROJECT: '/p' });
  });

  it('runs onDeactivate, then the child exits by itself with code 0', async () => {
    const run = await startChild();
    await run.moduleRef.onDeactivate('upgrade');
    expect(await run.exited).toBe(0);
    expect(run.logs.some(([, m]) => m === 'deactivated upgrade')).toBe(true);
    // 已退出的子进程：再次停用直接完成
    await expect(run.moduleRef.onDeactivate('shutdown')).resolves.toBeUndefined();
    run.rpc.close();
  });

  it('reports fatal on an uncaught exception, exits with code 1 and fails pending calls', async () => {
    const run = await startChild();
    // 先挂上处理函数，避免子进程退出时被当作未处理的拒绝
    const hanging = run.moduleRef.controllers.Fx.hang({}, makeInvocation([])).then(() => 'resolved', (e: unknown) => e);
    await run.moduleRef.controllers.Fx.crashLater({}, makeInvocation([]));
    expect(await run.exited).toBe(1);
    const hangError = await hanging;
    expect(hangError).toBeInstanceOf(HttpException);
    expect((hangError as HttpException).getStatus()).toBe(503);
    expect(run.fatals[0]?.kind).toBe('uncaughtException');
    expect(run.fatals[0]?.message).toContain('async crash');
    await expect(run.rpc.request('anything')).rejects.toMatchObject({ code: APP_PROCESS_EXITED });
    expect(run.registry.sizes().invocations).toBe(0);
  });
});

describe('ChildAppHost over a memory transport (T-P-13)', () => {
  function setup(now: { t: number }) {
    const pair = createMemoryTransportPair();
    const parentRpc = new RpcChannel(pair.a, { defaultTimeoutMs: 5000 });
    const childRpc = new RpcChannel(pair.b, { defaultTimeoutMs: 5000 });
    const host = new ChildAppHost(childRpc, { now: () => now.t });
    const registry = new HostCallbackRegistry();
    const logs: string[] = [];
    registerHostServices(parentRpc, {
      appId: APP_ID,
      registry,
      host: {
        logger: { log: m => logs.push(m), warn: m => logs.push(m), error: m => logs.push(m) },
        llm: { call: async () => ({ text: '' }) },
        tools: { call: async () => null },
        platform: fakePlatform,
      },
    });
    return { parentRpc, childRpc, host, registry, logs, close: pair.close };
  }

  const init = (): InitParams => ({
    appId: APP_ID, installDir: FIXTURE_DIR, entry: FIXTURE_ENTRY, moduleName: 'FixtureModule',
    config: {}, usesPlatformTools: [], platformMethods: listPlatformMethods(fakePlatform), hasConnections: false,
  });

  it('re-creates expired tool instances once and then executes', async () => {
    const now = { t: 1_000 };
    const s = setup(now);
    const ready = await s.parentRpc.request<ReadyResult>(CHILD_METHODS.init, init());
    const ref = createProxyModuleRef(s.parentRpc, ready, s.registry, { appId: APP_ID });
    const tools = await ref.toolProviders[0].createTools({ principal });
    expect(s.host.handleCount()).toBe(tools.length);
    now.t += TOOL_HANDLE_TTL_MS + 1;
    s.host.sweepHandles();
    expect(s.host.handleCount()).toBe(0);
    await expect(toolByName(tools, 'fx_echo').execute('x', { text: 'again' })).resolves.toEqual({ content: [{ type: 'text', text: 'again' }] });
    expect(s.host.handleCount()).toBe(tools.length);
    s.close();
  });

  // T-P-18（MC11）：子进程重启时由 InitParams.license 带入当前状态（只读期内重启仍是 readonly）
  it('starts ctx.license from InitParams.license and defaults to valid without it', async () => {
    const invoke = (s: ReturnType<typeof setup>) => s.parentRpc.request(CHILD_METHODS.controllerInvoke, {
      className: 'Fx', method: 'license', body: {}, invocation: { appId: APP_ID, requestId: 'r', roleIds: [], permissions: [] },
    });
    const until = '2026-12-31T00:00:00.000Z';
    const a = setup({ t: 0 });
    await a.parentRpc.request(CHILD_METHODS.init, { ...init(), license: { state: 'readonly', readonlyUntil: until } });
    await expect(invoke(a)).resolves.toEqual({
      ctx: { state: 'readonly', readonlyUntil: until },
      invocation: { state: 'readonly', readonlyUntil: until },
    });
    a.close();

    const b = setup({ t: 0 });
    await b.parentRpc.request(CHILD_METHODS.init, init());
    await expect(invoke(b)).resolves.toEqual({
      ctx: { state: 'valid', readonlyUntil: null },
      invocation: { state: 'valid', readonlyUntil: null },
    });
    b.close();
  });

  it('rejects a second init and calls before init', async () => {
    const s = setup({ t: 0 });
    await expect(s.parentRpc.request(CHILD_METHODS.toolsCreate, { providerIndex: 0, ctx: {} })).rejects.toMatchObject({ code: 'APP_NOT_INITIALIZED' });
    await s.parentRpc.request(CHILD_METHODS.init, init());
    await expect(s.parentRpc.request(CHILD_METHODS.init, init())).rejects.toThrow('already initialized');
    s.close();
  });

  it('only exposes controller methods found on the instance', async () => {
    const s = setup({ t: 0 });
    await s.parentRpc.request(CHILD_METHODS.init, init());
    const call = (method: string) => s.parentRpc.request(CHILD_METHODS.controllerInvoke, {
      className: 'Fx', method, body: {}, invocation: { appId: APP_ID, requestId: 'r', roleIds: [], permissions: [] },
    });
    await expect(call('constructor')).rejects.toThrow('not available');
    await expect(call('toString')).rejects.toThrow('not available');
    await expect(call('__proto__')).rejects.toThrow('not available');
    s.close();
  });

  it('refuses forged invocation handles and platform paths outside the facade', async () => {
    const s = setup({ t: 0 });
    // 子进程一侧直接发请求，模拟被篡改的子进程
    await expect(s.childRpc.request(HOST_METHODS.invocationToolsCall, { requestId: 'forged', name: 'generate_pdf', params: {} }))
      .rejects.toMatchObject({ code: INVOCATION_EXPIRED });
    await expect(s.childRpc.request(`${HOST_METHODS.toolCtxConnections}.listBindings`, { handle: 'forged' }))
      .rejects.toMatchObject({ code: INVOCATION_EXPIRED });
    await expect(s.childRpc.request(HOST_METHODS.platformCall, { path: 'constructor', args: [] })).rejects.toThrow('not available');
    await expect(s.childRpc.request(HOST_METHODS.platformCall, { path: 'market.constructor', args: [] })).rejects.toThrow('not available');
    await expect(s.childRpc.request(HOST_METHODS.platformCall, { path: 'market.websiteUrl', args: [] })).resolves.toBe('https://example.test');
    await expect(s.childRpc.request(`${HOST_METHODS.connections}.listBindings`, {})).rejects.toThrow('Connection binding service not available');
    s.close();
  });
});
