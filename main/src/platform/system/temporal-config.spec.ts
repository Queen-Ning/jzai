/**
 * T-P-17（MC13）：Temporal 配置解析。system.json 为默认来源，TEMPORAL_ENABLED、TEMPORAL_ADDRESS 非空时覆盖。
 */
import { DEFAULT_TEMPORAL_ADDRESS, TemporalNotEnabledError, parseTemporalAddress, resolveTemporalSettings } from './temporal-config';

describe('resolveTemporalSettings（MC13）', () => {
  it('defaults to disabled with temporal:7233 when nothing is configured', () => {
    expect(resolveTemporalSettings({}, {})).toEqual({
      enabled: false,
      address: DEFAULT_TEMPORAL_ADDRESS,
      source: { enabled: 'default', address: 'default' },
    });
    expect(DEFAULT_TEMPORAL_ADDRESS).toBe('temporal:7233');
  });

  it('reads enabled and address from system.json', () => {
    const s = resolveTemporalSettings({ temporal: { enabled: true, address: '127.0.0.1:7233' } }, {});
    expect(s).toMatchObject({ enabled: true, address: '127.0.0.1:7233', source: { enabled: 'system.json', address: 'system.json' } });
  });

  it('non-empty environment variables override system.json', () => {
    const s = resolveTemporalSettings(
      { temporal: { enabled: false, address: 'temporal:7233' } },
      { TEMPORAL_ENABLED: 'true', TEMPORAL_ADDRESS: 'tp:17233' },
    );
    expect(s).toMatchObject({ enabled: true, address: 'tp:17233', source: { enabled: 'env', address: 'env' } });
    expect(resolveTemporalSettings({ temporal: { enabled: true } }, { TEMPORAL_ENABLED: 'false' }).enabled).toBe(false);
  });

  it('empty environment variables (compose default) fall back to system.json', () => {
    const s = resolveTemporalSettings({ temporal: { enabled: true, address: 'x:1' } }, { TEMPORAL_ENABLED: '', TEMPORAL_ADDRESS: '  ' });
    expect(s).toMatchObject({ enabled: true, address: 'x:1', source: { enabled: 'system.json', address: 'system.json' } });
  });

  it('accepts common truthy strings and treats anything else as disabled', () => {
    for (const v of ['1', 'true', 'TRUE', 'yes', 'on']) expect(resolveTemporalSettings({}, { TEMPORAL_ENABLED: v }).enabled).toBe(true);
    for (const v of ['0', 'false', 'no', 'off', 'maybe']) expect(resolveTemporalSettings({}, { TEMPORAL_ENABLED: v }).enabled).toBe(false);
    expect(resolveTemporalSettings({ temporal: { enabled: 'true' } }, {}).enabled).toBe(true);
    expect(resolveTemporalSettings({ temporal: 'on' } as any, {}).enabled).toBe(false);
  });
});

describe('parseTemporalAddress（MC13）', () => {
  it('parses host:port, IPv4 and bracketed IPv6', () => {
    expect(parseTemporalAddress('temporal:7233')).toEqual({ host: 'temporal', port: 7233 });
    expect(parseTemporalAddress(' 127.0.0.1:7233 ')).toEqual({ host: '127.0.0.1', port: 7233 });
    expect(parseTemporalAddress('[::1]:7233')).toEqual({ host: '::1', port: 7233 });
  });

  it('rejects missing ports, out-of-range ports and URLs', () => {
    for (const bad of ['temporal', 'temporal:', 'temporal:0', 'temporal:70000', 'http://temporal:7233', '', 'a b:1']) {
      expect(parseTemporalAddress(bad)).toBeNull();
    }
  });
});

describe('TemporalNotEnabledError', () => {
  it('carries the TEMPORAL_NOT_ENABLED code', () => {
    const err = new TemporalNotEnabledError();
    expect(err.code).toBe('TEMPORAL_NOT_ENABLED');
    expect(err.name).toBe('TemporalNotEnabledError');
    expect(err.message).toContain('TEMPORAL_NOT_ENABLED');
  });
});
