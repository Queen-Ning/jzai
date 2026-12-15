/**
 * T-P-18（MC11）：应用市场审计经 market.setAppStatus 回写授权状态时，运行状态跟随
 * （到期：先改注册表再交给 AppLicenseRuntimeService.applyStatus；恢复：交给 runtime.restore 复查完整性后改注册表）。
 */
import { AppPlatformService } from './app-platform.service';
import { AppLicenseRuntimeService } from './app-license-runtime.service';

function setup(status: string, runtimeAvailable = true) {
  const app = { appId: 'com.acme.paid', status };
  const registry = {
    findOne: jest.fn(async () => ({ ...app })), // 与真实注册表一致：每次返回新的行对象
    updateStatus: jest.fn(async (_id: string, s: string) => { app.status = s; }),
  };
  const runtime = {
    applyStatus: jest.fn(async () => ({ state: 'expired', readonlyUntil: null })),
    restore: jest.fn(async () => ({ restored: true, state: { state: 'valid', readonlyUntil: null } })),
  };
  const moduleRef = {
    get: jest.fn((cls: unknown) => (cls === AppLicenseRuntimeService && runtimeAvailable ? runtime : undefined)),
  };
  const none = {} as any;
  const platform = new AppPlatformService(moduleRef as any, registry as any, none, none, none, none, none, none, none, none, none);
  const setAppStatus = (s: 'active' | 'license_expired') => (platform as any).setAppStatus('com.acme.paid', s);
  return { app, registry, runtime, setAppStatus };
}

describe('market.setAppStatus 与授权运行联动（MC11 / T-P-18）', () => {
  it('expiry: writes license_expired first, then lets the runtime deactivate or enter read-only', async () => {
    const s = setup('active');
    await s.setAppStatus('license_expired');
    expect(s.registry.updateStatus).toHaveBeenCalledWith('com.acme.paid', 'license_expired');
    expect(s.runtime.applyStatus).toHaveBeenCalledWith('com.acme.paid', 'active', 'license_expired');
    expect(s.registry.updateStatus.mock.invocationCallOrder[0]).toBeLessThan(s.runtime.applyStatus.mock.invocationCallOrder[0]);
  });

  it('restore: hands over to runtime.restore (integrity check) and does not write active itself', async () => {
    const s = setup('license_expired');
    await s.setAppStatus('active');
    expect(s.runtime.restore).toHaveBeenCalledWith(expect.objectContaining({ appId: 'com.acme.paid', status: 'license_expired' }));
    expect(s.registry.updateStatus).not.toHaveBeenCalled();
  });

  it('without the runtime service, only the registry status changes (previous behaviour)', async () => {
    const s = setup('license_expired', false);
    await s.setAppStatus('active');
    expect(s.registry.updateStatus).toHaveBeenCalledWith('com.acme.paid', 'active');
  });

  it('market.listInstalledApps reports the read-only deadline (for the app store installed list, T-P-11)', async () => {
    const until = new Date('2026-12-07T00:00:00Z');
    const registry = {
      findAll: jest.fn(async () => [
        { appId: 'io.jzai.esuite', version: '1.0.0', status: 'license_expired', licenseReadonlyUntil: until },
        { appId: 'com.acme.free', version: '1.0.0', status: 'active', licenseReadonlyUntil: null },
      ]),
    };
    const none = {} as any;
    const platform = new AppPlatformService(none, registry as any, none, none, none, none, none, none, none, none, none);
    const rows = await (platform as any).listInstalledApps();
    expect(rows.map((r: any) => r.licenseReadonlyUntil)).toEqual([until.toISOString(), null]);
  });

  it('refuses transitions from non-license states and unknown target states', async () => {
    await expect(setup('upgrading').setAppStatus('license_expired')).rejects.toThrow('不允许审计回写');
    await expect(setup('active').setAppStatus('failed' as any)).rejects.toThrow('仅允许 active | license_expired');
  });
});
