/**
 * T-P-08（MC07）：接线部分 —— manifest 校验（C08）、激活时 ctx.inbox 的注入条件（C09）、网关用户房间（C10）、
 * 独立进程应用经 RPC 使用 ctx.inbox、控制器只作用于当前用户。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppValidatorService } from '../app-store/validators/app-validator.service';
import { AppActivationService } from '../app-store/services/app-activation.service';
import { InboxService } from './inbox.service';
import { InboxController } from './inbox.controller';
import { ChatGateway } from '../../agent/core/agent.gateway';
import { RpcChannel, createMemoryTransportPair } from '../app-store/runtime/process/rpc-channel';
import { HostCallbackRegistry, registerHostServices } from '../app-store/runtime/process/host-services';
import { ChildAppContext } from '../app-store/runtime/process/child/child-app-context';

async function validatorCodes(manifest: unknown): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-inbox-'));
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'index.js'), 'class InboxProbe { static forApp() { return {}; } }\nexports.InboxProbe = InboxProbe;\n');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
    const report = await new AppValidatorService().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
    return report.criticals.map(r => r.code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const baseManifest = (inbox?: unknown) => ({
  manifestVersion: '1.0', appId: 'com.acme.inbox', shortName: 'inbox-probe', nsPrefix: 'ib', name: { zh: '待办探针' }, version: '1.0.0',
  platformCapabilities: ['inbox:publish'],
  backend: { entry: 'dist/index.js', module: 'InboxProbe', controllers: [{ class: 'Inbox', handlers: ['Inbox.action', 'Inbox.list'] }] },
  ...(inbox !== undefined ? { inbox } : {}),
});

describe('manifest inbox.actionHandler（MC07 / T-P-08）', () => {
  // T-P-08-C08
  it('C08: an actionHandler not listed in backend handlers is critical INBOX_ACTION_HANDLER_UNKNOWN', async () => {
    expect(await validatorCodes(baseManifest({ actionHandler: 'Inbox.approve' }))).toEqual(['INBOX_ACTION_HANDLER_UNKNOWN']);
    expect(await validatorCodes(baseManifest({ actionHandler: 'constructor' }))).toEqual(['INBOX_ACTION_HANDLER_UNKNOWN']);
    expect(await validatorCodes({ ...baseManifest({ actionHandler: 'Inbox.action' }), backend: undefined }))
      .toEqual(['INBOX_ACTION_HANDLER_UNKNOWN']);
  });

  it('accepts a declared handler and manifests without an inbox section (inbox:publish is not first-party only)', async () => {
    expect(await validatorCodes(baseManifest({ actionHandler: 'Inbox.action' }))).toEqual([]);
    expect(await validatorCodes(baseManifest())).toEqual([]);
  });
});

describe('ctx.inbox 的注入（MC07 / T-P-08）', () => {
  let root: string;
  afterEach(() => {
    delete (global as any).nestApp;
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function activate(platformCapabilities: string[] | undefined, inboxAvailable = true) {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'inbox-activate-'));
    fs.writeFileSync(path.join(root, 'backend.js'), 'module.exports = {};');
    const loader = { load: jest.fn().mockReturnValue({ moduleRef: { toolProviders: [] } }) };
    const clientFor = jest.fn((appId: string) => ({ appId, sendMessage: jest.fn(), upsertTask: jest.fn() }));
    (global as any).nestApp = {
      get: jest.fn((type: { name: string }) => (type.name === 'InboxService' && inboxAvailable ? { clientFor } : undefined)),
    };
    const activation = new AppActivationService(
      { findOne: jest.fn().mockResolvedValue({ shortName: 'probe', config: {} }) } as any,
      {} as any, {} as any, loader as any, { loadAll: jest.fn() } as any,
      { getAgentsDir: jest.fn(), getConfigDir: jest.fn(), getRoot: jest.fn(() => root) } as any,
      { replaceForApp: jest.fn(), removeForApp: jest.fn() } as any,
      { append: jest.fn(), read: jest.fn().mockReturnValue([]) } as any,
      { buildFacade: jest.fn().mockReturnValue(undefined) } as any,
      {} as any,
    );
    await (activation as any).loadBackend('com.acme.inbox', root, {
      shortName: 'probe', platformCapabilities,
      backend: { entry: 'backend.js', module: 'ProbeModule', toolProviders: [] },
    });
    return { ctx: loader.load.mock.calls[0][3], clientFor };
  }

  // T-P-08-C09
  it('C09: without inbox:publish ctx.inbox is undefined', async () => {
    const { ctx, clientFor } = await activate(['connections']);
    expect(ctx.inbox).toBeUndefined();
    expect(clientFor).not.toHaveBeenCalled();
    expect((await activate(undefined)).ctx.inbox).toBeUndefined();
  });

  it('with inbox:publish ctx.inbox is the client bound to the app; undefined when the inbox module is absent', async () => {
    const { ctx, clientFor } = await activate(['inbox:publish']);
    expect(clientFor).toHaveBeenCalledWith('com.acme.inbox');
    expect(ctx.inbox).toEqual(expect.objectContaining({ appId: 'com.acme.inbox' }));
    expect((await activate(['inbox:publish'], false)).ctx.inbox).toBeUndefined();
  });
});

describe('独立进程应用的 ctx.inbox（MC07 / T-P-08）', () => {
  function pair(hostInbox: any, hasInbox: boolean) {
    const p = createMemoryTransportPair();
    const parent = new RpcChannel(p.a, { defaultTimeoutMs: 2000 });
    const child = new RpcChannel(p.b, { defaultTimeoutMs: 2000 });
    registerHostServices(parent, {
      appId: 'io.jzai.esuite', registry: new HostCallbackRegistry(),
      host: { logger: { log() {}, warn() {}, error() {} }, llm: { call: async () => ({ text: '' }) }, tools: { call: async () => null }, inbox: hostInbox },
    });
    const ctx = new ChildAppContext({
      appId: 'io.jzai.esuite', installDir: '/x', entry: '/x/a.js', moduleName: 'M', config: {},
      usesPlatformTools: [], platformMethods: [], hasConnections: false, hasInbox,
    }, child, undefined);
    return { ctx, child, close: p.close };
  }

  it('calls the parent inbox client over RPC and returns its result', async () => {
    const hostInbox = {
      sendMessage: jest.fn(async () => ({ ids: ['m1'], deduplicated: 0 })),
      upsertTask: jest.fn(async () => { const e: any = new Error('Unknown or disabled users: u9'); e.status = 400; throw e; }),
    };
    const s = pair(hostInbox, true);
    await expect(s.ctx.inbox!.sendMessage({ userIds: ['u1'], category: 'system', title: 'x' })).resolves.toEqual({ ids: ['m1'], deduplicated: 0 });
    expect(hostInbox.sendMessage).toHaveBeenCalledWith({ userIds: ['u1'], category: 'system', title: 'x' });
    const err: any = await s.ctx.inbox!.upsertTask({ taskRef: 't' } as any).catch(e => e);
    expect(err.message).toBe('Unknown or disabled users: u9');
    expect(err.status).toBe(400);
    s.close();
  });

  it('is undefined in the child without hasInbox, and the parent refuses calls when it has no inbox', async () => {
    const s = pair(undefined, false);
    expect(s.ctx.inbox).toBeUndefined();
    await expect(s.child.request('host.inbox.sendMessage', { input: {} })).rejects.toThrow('Inbox is not available for app io.jzai.esuite');
    s.close();
  });
});

describe('ChatGateway 用户房间（MC07 / T-P-08）', () => {
  // T-P-08-C10
  it('C10: a connecting socket of u1 joins room user:u1', async () => {
    const userService: any = {
      verifyToken: () => ({ id: 'u1', username: 'u1', name: 'u1', role: { permissions: ['chat:use'] } }),
      decodeOem: () => null,
    };
    const gateway = new ChatGateway(
      { warmupAgent: async () => {} } as any, {} as any, userService, { registerUser: () => {} } as any, {} as any,
    );
    const client: any = { id: 'sock-1', handshake: { auth: { token: 't' }, query: {}, headers: {} }, join: jest.fn(), emit: jest.fn(), disconnect: jest.fn() };
    await gateway.handleConnection(client);
    expect(client.join).toHaveBeenCalledWith('user:u1');
    expect(client.disconnect).not.toHaveBeenCalled();
  });
});

describe('InboxController（MC07 / T-P-08）', () => {
  it('scopes every call to req.user and rejects requests without a user', async () => {
    const inbox = {
      counts: jest.fn(async () => ({ openTasks: 0, urgentTasks: 0, unreadMessages: 0 })),
      listTasks: jest.fn(async () => []), listMessages: jest.fn(async () => []),
      markRead: jest.fn(async () => ({ updated: 0 })), runAction: jest.fn(async () => ({ ok: true })),
    };
    const c = new InboxController(inbox as unknown as InboxService);
    const req = { user: { id: 'u1' } };
    await c.summary(req);
    await c.tasks(req, 'done', '500');
    await c.messages(req, '1', undefined);
    await c.markRead(req, { ids: ['a'], all: 'yes' });
    await c.runAction('t1', 'approve', { input: 'x' }, req);
    expect(inbox.counts).toHaveBeenCalledWith('u1');
    expect(inbox.listTasks).toHaveBeenCalledWith('u1', 'done', 500);
    expect(inbox.listMessages).toHaveBeenCalledWith('u1', true, 50);
    expect(inbox.markRead).toHaveBeenCalledWith('u1', ['a'], false);
    expect(inbox.runAction).toHaveBeenCalledWith('t1', 'approve', { input: 'x' }, req.user);
    expect(() => c.summary({})).toThrow();
    expect(() => c.runAction('t1', 'approve', {}, {})).toThrow();
    expect(inbox.runAction).toHaveBeenCalledTimes(1);
  });
});
