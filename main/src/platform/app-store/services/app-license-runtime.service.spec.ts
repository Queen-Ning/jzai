/**
 * T-P-18（MC11）：订阅授权与运行联动 —— 到期停用、只读期、只读期满、续订恢复与完整性复查、启动时筛选。
 */
import { AppLicenseRuntimeService, effectiveLicensePolicy, licenseStateOf } from './app-license-runtime.service';
import type { InstalledApp } from './app-registry.service';

const DAY = 24 * 3600 * 1000;

function makeApp(over: Partial<InstalledApp> & { appId: string }): InstalledApp {
  return {
    id: over.appId,
    shortName: over.appId,
    nsPrefix: 'x',
    version: '1.0.0',
    name: { zh: over.appId },
    manifest: { appId: over.appId, requiresLicense: true } as any,
    config: {},
    status: 'active',
    installedAt: new Date(),
    updatedAt: new Date(),
    installDir: `/apps/${over.appId}`,
    licenseBlob: 'blob',
    licenseReadonlyUntil: null,
    signatureVerified: true,
    ...over,
  } as InstalledApp;
}

function setup(apps: InstalledApp[], opts: { loaded?: string[]; integrity?: 'valid' | 'invalid' | 'unsigned' } = {}) {
  const rows = new Map(apps.map(a => [a.appId, { ...a }]));
  const registry = {
    findOne: jest.fn(async (id: string) => (rows.has(id) ? { ...rows.get(id)! } : null)),
    findAll: jest.fn(async () => [...rows.values()].map(r => ({ ...r }))),
    updateStatus: jest.fn(async (id: string, status: any) => { rows.get(id)!.status = status; }),
    updateLicenseReadonlyUntil: jest.fn(async (id: string, until: Date | null) => { rows.get(id)!.licenseReadonlyUntil = until; }),
  };
  const loaded = new Set(opts.loaded ?? []);
  const loader = {
    isLoaded: jest.fn((id: string) => loaded.has(id)),
    notifyLicenseChange: jest.fn(() => true),
  };
  const signatures = {
    verifyDirectory: jest.fn(() => ({ status: opts.integrity ?? 'valid', detail: opts.integrity === 'invalid' ? 'hash mismatch: dist/a.js' : undefined })),
  };
  const activation = {
    deactivateApp: jest.fn(async (id: string) => { loaded.delete(id); }),
    activateApp: jest.fn(async (id: string) => { loaded.add(id); }),
  };
  const toolRegistry = { setLicenseBlocked: jest.fn() };
  const moduleRef = {
    get: jest.fn((cls: any) => {
      if (cls?.name === 'AppActivationService') return activation;
      if (cls?.name === 'DynamicToolProviderRegistry') return toolRegistry;
      return undefined;
    }),
  };
  const audit = { log: jest.fn(async () => undefined) };
  const runtime = new AppLicenseRuntimeService(
    registry as any, signatures as any, loader as any, moduleRef as any, audit as any,
  );
  return { runtime, rows, registry, loader, signatures, activation, toolRegistry, audit, loaded };
}

const readonlyManifest = (appId: string, days = 30) =>
  ({ appId, requiresLicense: true, licensePolicy: { onExpired: 'readonly', readonlyDays: days } }) as any;

describe('AppLicenseRuntimeService（MC11 / T-P-18）', () => {
  // T-P-18-C01
  it('C01: policy deactivate → deactivateApp(app, "license"), state expired, tools blocked', async () => {
    const s = setup([makeApp({ appId: 'com.acme.paid', status: 'license_expired' })], { loaded: ['com.acme.paid'] });
    const state = await s.runtime.applyStatus('com.acme.paid', 'active', 'license_expired');
    expect(state).toEqual({ state: 'expired', readonlyUntil: null });
    expect(s.activation.deactivateApp).toHaveBeenCalledWith('com.acme.paid', 'license');
    expect(s.runtime.isBlocked('com.acme.paid')).toBe(true);
    expect(s.toolRegistry.setLicenseBlocked).toHaveBeenLastCalledWith('com.acme.paid', true);
    expect(s.audit.log).toHaveBeenCalledWith('com.acme.paid', 'license_deactivated', null, { cause: 'expired' });
  });

  // T-P-18-C02
  it('C02: policy readonly 30 days → backend kept, readonly_until ≈ now + 30d, onLicenseChange("readonly")', async () => {
    const appId = 'io.jzai.esuite';
    const s = setup([makeApp({ appId, status: 'license_expired', manifest: readonlyManifest(appId) })], { loaded: [appId] });
    const before = Date.now();
    const state = await s.runtime.applyStatus(appId, 'active', 'license_expired');
    expect(state.state).toBe('readonly');
    const until = new Date(state.readonlyUntil!).getTime();
    expect(until).toBeGreaterThanOrEqual(before + 30 * DAY);
    expect(until).toBeLessThanOrEqual(Date.now() + 30 * DAY);
    expect(s.registry.updateLicenseReadonlyUntil).toHaveBeenCalledWith(appId, expect.any(Date));
    expect(s.activation.deactivateApp).not.toHaveBeenCalled();
    expect(s.loader.notifyLicenseChange).toHaveBeenCalledWith(appId, state);
    expect(s.runtime.getState(appId)).toEqual(state);
    expect(s.runtime.isBlocked(appId)).toBe(false);
  });

  it('readonly period is not extended when expiry is reported again (daily audit, upgrade)', async () => {
    const appId = 'io.jzai.esuite';
    const until = new Date(Date.now() + 5 * DAY);
    const s = setup([makeApp({ appId, status: 'license_expired', manifest: readonlyManifest(appId), licenseReadonlyUntil: until })], { loaded: [appId] });
    s.runtime.shouldActivate((await s.registry.findOne(appId))!);
    const state = await s.runtime.applyStatus(appId, 'license_expired', 'license_expired');
    expect(state).toEqual({ state: 'readonly', readonlyUntil: until.toISOString() });
    expect(s.registry.updateLicenseReadonlyUntil).not.toHaveBeenCalled();
    expect(s.loader.notifyLicenseChange).not.toHaveBeenCalled();
  });

  it('an app that never had a license (installed without one) is deactivated even with policy readonly', async () => {
    const appId = 'io.jzai.esuite';
    const s = setup([makeApp({ appId, status: 'license_expired', manifest: readonlyManifest(appId), licenseBlob: null })], { loaded: [appId] });
    expect((await s.runtime.applyStatus(appId, 'installing', 'license_expired')).state).toBe('expired');
    expect(s.activation.deactivateApp).toHaveBeenCalledWith(appId, 'license');
  });

  it('readonly is first-party only at runtime too (a third-party manifest falls back to deactivate)', () => {
    expect(effectiveLicensePolicy(readonlyManifest('com.acme.x'))).toEqual({ onExpired: 'deactivate', readonlyDays: 0 });
    expect(effectiveLicensePolicy(readonlyManifest('io.jzai.x', 0))).toEqual({ onExpired: 'deactivate', readonlyDays: 0 });
    expect(effectiveLicensePolicy(readonlyManifest('io.jzai.x', 30))).toEqual({ onExpired: 'readonly', readonlyDays: 30 });
    expect(effectiveLicensePolicy(undefined)).toEqual({ onExpired: 'deactivate', readonlyDays: 0 });
  });

  // T-P-18-C03
  it('C03: sweep() deactivates apps whose read-only period has ended; status stays license_expired', async () => {
    const appId = 'io.jzai.esuite';
    const s = setup([
      makeApp({ appId, status: 'license_expired', manifest: readonlyManifest(appId), licenseReadonlyUntil: new Date(Date.now() + 1000) }),
      makeApp({ appId: 'io.jzai.other', status: 'license_expired', manifest: readonlyManifest('io.jzai.other'), licenseReadonlyUntil: new Date(Date.now() + 10 * DAY) }),
    ], { loaded: [appId, 'io.jzai.other'] });
    for (const a of await s.registry.findAll()) s.runtime.shouldActivate(a);
    const stopped = await s.runtime.sweep(Date.now() + 2000);
    expect(stopped).toEqual([appId]);
    expect(s.activation.deactivateApp).toHaveBeenCalledTimes(1);
    expect(s.activation.deactivateApp).toHaveBeenCalledWith(appId, 'license');
    expect(s.rows.get(appId)!.status).toBe('license_expired');
    expect(s.runtime.getState(appId).state).toBe('expired');
    expect(s.runtime.getState('io.jzai.other').state).toBe('readonly');
  });

  // T-P-18-C04
  it('C04: restore with an intact package → status active, backend re-activated, onLicenseChange not needed', async () => {
    const s = setup([makeApp({ appId: 'com.acme.paid', status: 'license_expired' })]);
    s.runtime.shouldActivate((await s.registry.findOne('com.acme.paid'))!);
    const result = await s.runtime.applyStatus('com.acme.paid', 'license_expired', 'active');
    expect(result).toEqual({ state: 'valid', readonlyUntil: null });
    expect(s.rows.get('com.acme.paid')!.status).toBe('active');
    expect(s.activation.activateApp).toHaveBeenCalledWith('com.acme.paid', '/apps/com.acme.paid', expect.anything());
    expect(s.runtime.isBlocked('com.acme.paid')).toBe(false);
    expect(s.toolRegistry.setLicenseBlocked).toHaveBeenLastCalledWith('com.acme.paid', false);
  });

  it('restore during the read-only period → clears readonly_until and notifies the running backend with "valid"', async () => {
    const appId = 'io.jzai.esuite';
    const s = setup([makeApp({ appId, status: 'license_expired', manifest: readonlyManifest(appId), licenseReadonlyUntil: new Date(Date.now() + DAY) })], { loaded: [appId] });
    s.runtime.shouldActivate((await s.registry.findOne(appId))!);
    await s.runtime.restore((await s.registry.findOne(appId))!);
    expect(s.registry.updateLicenseReadonlyUntil).toHaveBeenCalledWith(appId, null);
    expect(s.loader.notifyLicenseChange).toHaveBeenCalledWith(appId, { state: 'valid', readonlyUntil: null });
    expect(s.activation.activateApp).not.toHaveBeenCalled();
  });

  // T-P-18-C05
  it('C05: restore with a tampered package → not activated, status stays license_expired, reason recorded', async () => {
    const s = setup([makeApp({ appId: 'com.acme.paid', status: 'license_expired' })], { integrity: 'invalid' });
    const result = await s.runtime.restore((await s.registry.findOne('com.acme.paid'))!);
    expect(result.restored).toBe(false);
    expect((result as any).reason).toContain('hash mismatch');
    expect(s.rows.get('com.acme.paid')!.status).toBe('license_expired');
    expect(s.activation.activateApp).not.toHaveBeenCalled();
    expect(s.audit.log).toHaveBeenCalledWith('com.acme.paid', 'license_restore_blocked', null, { reason: expect.stringContaining('hash mismatch') });
    expect(s.runtime.isBlocked('com.acme.paid')).toBe(true);
  });

  it('a package that was verified at install but lost its signature file is treated as tampered', async () => {
    const s = setup([makeApp({ appId: 'com.acme.paid', status: 'license_expired', signatureVerified: true })], { integrity: 'unsigned' });
    expect((await s.runtime.restore((await s.registry.findOne('com.acme.paid'))!)).restored).toBe(false);
    const s2 = setup([makeApp({ appId: 'com.acme.free', status: 'license_expired', signatureVerified: false })], { integrity: 'unsigned' });
    expect((await s2.runtime.restore((await s2.registry.findOne('com.acme.free'))!)).restored).toBe(true);
  });

  // T-P-18-C06
  it('C06: startup filter activates active apps and apps within the read-only period only', () => {
    const s = setup([]);
    const now = Date.now();
    expect(s.runtime.shouldActivate(makeApp({ appId: 'a', status: 'active' }), now)).toBe(true);
    expect(s.runtime.shouldActivate(makeApp({ appId: 'in', status: 'license_expired', licenseReadonlyUntil: new Date(now + DAY) }), now)).toBe(true);
    expect(s.runtime.shouldActivate(makeApp({ appId: 'out', status: 'license_expired', licenseReadonlyUntil: new Date(now - 1) }), now)).toBe(false);
    expect(s.runtime.shouldActivate(makeApp({ appId: 'none', status: 'license_expired' }), now)).toBe(false);
    expect(s.runtime.shouldActivate(makeApp({ appId: 'f', status: 'failed' }), now)).toBe(false);
    expect(s.runtime.getState('in').state).toBe('readonly');
    expect(s.runtime.isBlocked('out')).toBe(true);
    expect(s.runtime.isBlocked('none')).toBe(true);
  });

  // T-P-18-C11
  it('C11: apps that do not require a license are unaffected (valid, never blocked)', () => {
    const s = setup([]);
    const free = makeApp({ appId: 'com.acme.free', status: 'active', manifest: { appId: 'com.acme.free' } as any, licenseBlob: null });
    expect(s.runtime.shouldActivate(free)).toBe(true);
    expect(s.runtime.getState('com.acme.free')).toEqual({ state: 'valid', readonlyUntil: null });
    expect(s.runtime.isBlocked('com.acme.free')).toBe(false);
    expect(licenseStateOf({ status: 'active', licenseReadonlyUntil: null })).toEqual({ state: 'valid', readonlyUntil: null });
  });

  it('runs the sweep on an hourly timer that does not keep the process alive', () => {
    jest.useFakeTimers();
    try {
      const s = setup([]);
      const sweep = jest.spyOn(s.runtime, 'sweep').mockResolvedValue([]);
      s.runtime.onModuleInit();
      jest.advanceTimersByTime(60 * 60 * 1000);
      expect(sweep).toHaveBeenCalledTimes(1);
      s.runtime.onModuleDestroy();
      jest.advanceTimersByTime(2 * 60 * 60 * 1000);
      expect(sweep).toHaveBeenCalledTimes(1);
    } finally {
      jest.useRealTimers();
    }
  });
});
