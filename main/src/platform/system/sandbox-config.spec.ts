import { SANDBOX_DEFAULTS, resolveSandboxSettings } from './sandbox-config';

describe('resolveSandboxSettings（MC16 / T-P-23）', () => {
  it('is disabled with defaults when system.json has no sandbox section', () => {
    const s = resolveSandboxSettings({}, {});
    expect(s.enabled).toBe(false);
    expect(s.source.enabled).toBe('default');
    expect(s.maxInstances).toBe(SANDBOX_DEFAULTS.maxInstances);
    expect(s.defaultCpuMs).toBe(SANDBOX_DEFAULTS.defaultCpuMs);
    expect(s.runnerPath).toBeUndefined();
  });

  it('reads system.json and lets a non-empty SANDBOX_ENABLED override enabled', () => {
    const cfg = { sandbox: { enabled: true, maxInstances: 2, defaultMemoryMb: 32, defaultCpuMs: 500, defaultTimeoutMs: 3000, runnerPath: ' /opt/r.js ' } };
    const s = resolveSandboxSettings(cfg, {});
    expect(s).toEqual(expect.objectContaining({ enabled: true, maxInstances: 2, defaultMemoryMb: 32, defaultCpuMs: 500, defaultTimeoutMs: 3000, runnerPath: '/opt/r.js' }));
    expect(s.source.enabled).toBe('system.json');
    expect(resolveSandboxSettings(cfg, { SANDBOX_ENABLED: 'false' }).enabled).toBe(false);
    expect(resolveSandboxSettings(cfg, { SANDBOX_ENABLED: '' }).enabled).toBe(true);
    expect(resolveSandboxSettings({}, { SANDBOX_ENABLED: 'on' })).toEqual(expect.objectContaining({ enabled: true, source: { enabled: 'env' } }));
  });

  it('accepts defaultFuel as an alias of defaultCpuMs and falls back on out-of-range values', () => {
    expect(resolveSandboxSettings({ sandbox: { defaultFuel: 750 } }, {}).defaultCpuMs).toBe(750);
    const s = resolveSandboxSettings({ sandbox: { maxInstances: 0, defaultMemoryMb: 99999, circuitThreshold: 'x' } }, {});
    expect(s.maxInstances).toBe(SANDBOX_DEFAULTS.maxInstances);
    expect(s.defaultMemoryMb).toBe(SANDBOX_DEFAULTS.defaultMemoryMb);
    expect(s.circuitThreshold).toBe(SANDBOX_DEFAULTS.circuitThreshold);
  });
});
