/**
 * ctx.platform.sandbox 的门面与独立进程接线（MC16 / T-P-23）：首方门控、调用方绑定，
 * 以及能力桥处理函数留在子进程、由父进程经 RPC 回调。
 */
import { ForbiddenException } from '@nestjs/common';
import { AppPlatformService } from '../app-store/services/app-platform.service';
import { RpcChannel, createMemoryTransportPair } from '../app-store/runtime/process/rpc-channel';
import { HostCallbackRegistry, registerHostServices } from '../app-store/runtime/process/host-services';
import { CHILD_METHODS, encodeAppError, listPlatformMethods, toTransferable } from '../app-store/runtime/process/protocol';
import { ChildAppContext } from '../app-store/runtime/process/child/child-app-context';
import { codeOfHostError } from './capability-bridge';
import { SandboxService } from './sandbox.service';

function fakeSandbox() {
  const handlers = new Map<string, unknown>();
  return {
    handlers,
    isEnabled: jest.fn(() => true),
    health: jest.fn(() => ({ enabled: true })),
    prepareArtifact: jest.fn(async (host: string, input: any) => ({ handle: 'sbx_1', hostAppId: host, appId: input.appId })),
    invoke: jest.fn(async (host: string, handle: string, req: any) => ({ ok: true, output: { host, handle, entry: req.entry }, wallMs: 1, cpuMs: 1, bridgeCalls: 0 })),
    disposeArtifact: jest.fn(async () => undefined),
    disposeVersion: jest.fn(async () => ({ disposed: 0 })),
    listArtifacts: jest.fn(() => []),
    setBridgeHandler: jest.fn((host: string, handler: unknown) => { if (handler) handlers.set(host, handler); else handlers.delete(host); }),
  };
}

function platformService(sandbox: ReturnType<typeof fakeSandbox>) {
  const moduleRef = { get: (cls: unknown) => (cls === SandboxService ? sandbox : undefined) };
  const svc = new AppPlatformService(moduleRef as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
  return svc;
}

const manifest = (appId: string, caps: string[]) => ({ appId, platformCapabilities: caps, shortName: 'x' }) as any;

describe('ctx.platform.sandbox（MC16 / T-P-23）', () => {
  it('is only built for first-party apps that declare platform:sandbox, and binds the caller', async () => {
    const sandbox = fakeSandbox();
    const svc = platformService(sandbox);
    expect(svc.buildFacade(manifest('com.acme.x', ['platform:sandbox']))).toBeUndefined();
    expect(svc.buildFacade(manifest('io.jzai.esuite', ['platform:temporal']))?.sandbox).toBeUndefined();
    const facade = svc.buildFacade(manifest('io.jzai.esuite', ['platform:sandbox']))!;
    expect(Object.keys(facade.sandbox!).sort()).toEqual(
      ['disposeArtifact', 'disposeVersion', 'health', 'invoke', 'isEnabled', 'listArtifacts', 'onBridgeCall', 'prepareArtifact'],
    );
    await facade.sandbox!.prepareArtifact({ appId: 'com.acme.orders' } as any);
    await facade.sandbox!.invoke('sbx_1', { entry: 'run', input: 1 });
    await facade.sandbox!.disposeVersion('com.acme.orders', '1.0.0');
    expect(sandbox.prepareArtifact).toHaveBeenCalledWith('io.jzai.esuite', expect.anything());
    expect(sandbox.invoke).toHaveBeenCalledWith('io.jzai.esuite', 'sbx_1', { entry: 'run', input: 1 });
    expect(sandbox.disposeVersion).toHaveBeenCalledWith('io.jzai.esuite', 'com.acme.orders', '1.0.0');
    expect(listPlatformMethods(facade)).toEqual(expect.arrayContaining(['sandbox.invoke', 'sandbox.onBridgeCall', 'sandbox.prepareArtifact']));
  });

  it('runs the bridge handler of a process-runtime host in the child; errors keep their status', async () => {
    const sandbox = fakeSandbox();
    const facade = platformService(sandbox).buildFacade(manifest('io.jzai.esuite', ['platform:sandbox']))!;
    const pair = createMemoryTransportPair();
    const parent = new RpcChannel(pair.a);
    const child = new RpcChannel(pair.b);
    registerHostServices(parent, {
      appId: 'io.jzai.esuite',
      host: { logger: { log() {}, warn() {}, error() {} }, llm: { call: jest.fn() }, tools: { call: jest.fn() }, platform: facade },
      registry: new HostCallbackRegistry(),
    });
    const ctx = new ChildAppContext({
      appId: 'io.jzai.esuite', installDir: '/tmp', entry: 'x', moduleName: 'X', config: {},
      usesPlatformTools: [], platformMethods: listPlatformMethods(facade), hasConnections: false,
    } as any, child, undefined);
    // 与 ChildAppHost 相同的处理：把父进程的回调交给 ctx
    child.onRequest(CHILD_METHODS.sandboxBridge, async params => {
      try {
        return toTransferable(await ctx.handleSandboxBridge(params));
      } catch (err) {
        throw encodeAppError(err);
      }
    });

    const seen: unknown[] = [];
    await ctx.platform.sandbox.onBridgeCall(async (call: any) => {
      seen.push(call);
      if (call.userId === 'clerk') throw new ForbiddenException('no permission');
      return { ok: call.capability };
    });
    const proxy = sandbox.handlers.get('io.jzai.esuite') as (call: unknown) => Promise<unknown>;
    expect(typeof proxy).toBe('function');
    await expect(proxy({ capability: 'order.read', userId: 'u1' })).resolves.toEqual({ ok: 'order.read' });
    const err = await proxy({ capability: 'order.ship', userId: 'clerk' }).catch(e => e);
    expect(codeOfHostError(err)).toEqual({ code: 'FORBIDDEN', message: 'no permission' });
    expect(seen).toHaveLength(2);

    // 其他门面方法照常经 RPC 转发，调用方由父进程绑定
    await expect(ctx.platform.sandbox.invoke('sbx_9', { entry: 'run', input: null })).resolves.toEqual(expect.objectContaining({
      ok: true, output: { host: 'io.jzai.esuite', handle: 'sbx_9', entry: 'run' },
    }));

    // 取消注册
    await ctx.platform.sandbox.onBridgeCall(null);
    expect(sandbox.handlers.has('io.jzai.esuite')).toBe(false);
    parent.close('done');
    child.close('done');
  });
});
