/**
 * T-P-17（MC13）：首方门面 ctx.platform.temporal —— 只返回连接参数（地址与命名空间），未启用时抛 TEMPORAL_NOT_ENABLED。
 */
import { AppPlatformService } from './app-platform.service';
import { listPlatformMethods } from '../runtime/process/protocol';
import { RpcChannel, createMemoryTransportPair } from '../runtime/process/rpc-channel';
import { HostCallbackRegistry, registerHostServices } from '../runtime/process/host-services';
import { buildPlatformFacade } from '../runtime/process/child/child-app-context';

function platformWith(systemConfig: Record<string, unknown> | undefined) {
  const appConfig = systemConfig === undefined ? undefined : ({ getSystemConfig: () => systemConfig } as any);
  const none = {} as any;
  return new AppPlatformService(none, none, none, none, none, none, none, none, none, none, appConfig);
}

function manifest(appId: string, caps: string[], shortName = 'jz-esuite') {
  return { manifestVersion: '1.0', appId, shortName, nsPrefix: 'es', name: { zh: '企业套件' }, version: '1.0.0', platformCapabilities: caps } as any;
}

describe('ctx.platform.temporal（MC13 / T-P-17）', () => {
  const saved = { enabled: process.env.TEMPORAL_ENABLED, address: process.env.TEMPORAL_ADDRESS };
  beforeEach(() => {
    delete process.env.TEMPORAL_ENABLED;
    delete process.env.TEMPORAL_ADDRESS;
  });
  afterAll(() => {
    if (saved.enabled === undefined) delete process.env.TEMPORAL_ENABLED; else process.env.TEMPORAL_ENABLED = saved.enabled;
    if (saved.address === undefined) delete process.env.TEMPORAL_ADDRESS; else process.env.TEMPORAL_ADDRESS = saved.address;
  });

  // T-P-17-C01
  it('C01: temporal.enabled false → getConnectionOptions throws TEMPORAL_NOT_ENABLED', async () => {
    const facade = platformWith({ temporal: { enabled: false, address: 'temporal:7233' } })
      .buildFacade(manifest('io.jzai.esuite', ['platform:temporal']));
    await expect(facade!.temporal!.getConnectionOptions()).rejects.toMatchObject({ code: 'TEMPORAL_NOT_ENABLED' });
    await expect(facade!.temporal!.isEnabled()).resolves.toBe(false);
  });

  // T-P-17-C02
  it('C02: enabled, shortName jz-esuite → { address: temporal:7233, namespace: jz-esuite }', async () => {
    const facade = platformWith({ temporal: { enabled: true } }).buildFacade(manifest('io.jzai.esuite', ['platform:temporal']));
    await expect(facade!.temporal!.getConnectionOptions()).resolves.toEqual({ address: 'temporal:7233', namespace: 'jz-esuite' });
    await expect(facade!.temporal!.isEnabled()).resolves.toBe(true);
  });

  it('reads the configuration at call time (system.json reload, TEMPORAL_ADDRESS override)', async () => {
    const config: Record<string, any> = { temporal: { enabled: false } };
    const facade = platformWith(config).buildFacade(manifest('io.jzai.esuite', ['platform:temporal']))!;
    await expect(facade.temporal!.isEnabled()).resolves.toBe(false);
    config.temporal = { enabled: true, address: '127.0.0.1:7233' };
    await expect(facade.temporal!.getConnectionOptions()).resolves.toEqual({ address: '127.0.0.1:7233', namespace: 'jz-esuite' });
    process.env.TEMPORAL_ADDRESS = 'temporal-alt:7233';
    await expect(facade.temporal!.getConnectionOptions()).resolves.toMatchObject({ address: 'temporal-alt:7233' });
  });

  it('is absent when the capability is not declared, and for third-party appIds', () => {
    const platform = platformWith({ temporal: { enabled: true } });
    expect(platform.buildFacade(manifest('io.jzai.esuite', []))).toBeUndefined();
    expect(platform.buildFacade(manifest('io.jzai.esuite', ['appstore:read-logs']))?.temporal).toBeUndefined();
    expect(platform.buildFacade(manifest('com.acme.flow', ['platform:temporal']))).toBeUndefined();
  });

  it('without AppConfigService only the environment counts (disabled by default)', async () => {
    const facade = platformWith(undefined).buildFacade(manifest('io.jzai.esuite', ['platform:temporal']))!;
    await expect(facade.temporal!.isEnabled()).resolves.toBe(false);
    process.env.TEMPORAL_ENABLED = 'true';
    await expect(facade.temporal!.getConnectionOptions()).resolves.toEqual({ address: 'temporal:7233', namespace: 'jz-esuite' });
  });

  it('works from an independent process over RPC: options resolve and TEMPORAL_NOT_ENABLED keeps its code', async () => {
    const config: Record<string, any> = { temporal: { enabled: false } };
    const facade = platformWith(config).buildFacade(manifest('io.jzai.esuite', ['platform:temporal']))!;
    expect(listPlatformMethods(facade)).toEqual(['temporal.getConnectionOptions', 'temporal.isEnabled']);

    const pair = createMemoryTransportPair();
    const parentRpc = new RpcChannel(pair.a, { defaultTimeoutMs: 5000 });
    const childRpc = new RpcChannel(pair.b, { defaultTimeoutMs: 5000 });
    try {
      registerHostServices(parentRpc, {
        appId: 'io.jzai.esuite',
        registry: new HostCallbackRegistry(),
        host: {
          logger: { log: () => undefined, warn: () => undefined, error: () => undefined },
          llm: { call: async () => ({ text: '' }) },
          tools: { call: async () => null },
          platform: facade,
        },
      });
      const child = buildPlatformFacade(childRpc, listPlatformMethods(facade)) as any;

      await expect(child.temporal.isEnabled()).resolves.toBe(false);
      const err = await child.temporal.getConnectionOptions().catch((e: unknown) => e);
      expect(err).toMatchObject({ code: 'TEMPORAL_NOT_ENABLED', name: 'TemporalNotEnabledError' });

      config.temporal = { enabled: true };
      await expect(child.temporal.getConnectionOptions()).resolves.toEqual({ address: 'temporal:7233', namespace: 'jz-esuite' });
    } finally {
      pair.close();
    }
  });
});
