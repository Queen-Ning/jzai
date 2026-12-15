/**
 * T-P-18（MC11）：setLicense 与导入前检查 —— 有效许可证恢复运行经运行时复查完整性；无效时不改状态。
 */
jest.mock('../../../edition/app-license', () => ({
  verifyAppLicense: jest.fn(),
  isAppLicenseExpired: jest.fn(),
}));

import { verifyAppLicense, isAppLicenseExpired } from '../../../edition/app-license';
import { AppLicenseService } from './app-license.service';

const verify = verifyAppLicense as jest.Mock;
const expired = isAppLicenseExpired as jest.Mock;

function setup(status: string, runtimeResult?: any) {
  const row: any = { appId: 'com.acme.paid', status, manifest: { appId: 'com.acme.paid' }, installDir: '/apps/x' };
  const db = { query: jest.fn(async () => ({ rows: [{ id: 'inst-1' }] })) };
  const registry = {
    updateLicense: jest.fn(async () => undefined),
    findOne: jest.fn(async () => ({ ...row })),
    updateStatus: jest.fn(async (_id: string, s: string) => { row.status = s; }),
  };
  const runtime = runtimeResult === undefined ? undefined : { restore: jest.fn(async () => runtimeResult) };
  const service = new AppLicenseService(db as any, registry as any, runtime as any);
  return { service, registry, runtime, row };
}

describe('AppLicenseService.setLicense（MC11 / T-P-18）', () => {
  beforeEach(() => {
    verify.mockReset();
    expired.mockReset();
    verify.mockReturnValue({ type: 'app', version: 1, appId: 'com.acme.paid', installationId: 'inst-1', expiresAt: Math.floor(Date.now() / 1000) + 86400 });
    expired.mockReturnValue(false);
  });

  it('restores an expired app through the runtime (integrity check + reactivation)', async () => {
    const s = setup('license_expired', { restored: true, state: { state: 'valid', readonlyUntil: null } });
    const result = await s.service.setLicense('com.acme.paid', 'blob');
    expect(s.registry.updateLicense).toHaveBeenCalledWith('com.acme.paid', 'blob', expect.any(Date));
    expect(s.runtime!.restore).toHaveBeenCalledWith(expect.objectContaining({ appId: 'com.acme.paid', licenseBlob: 'blob' }));
    expect(result).toMatchObject({ status: 'active', restored: true, expired: false });
    expect(s.registry.updateStatus).not.toHaveBeenCalled();
  });

  it('keeps license_expired and returns the reason when the runtime refuses (tampered package)', async () => {
    const s = setup('license_expired', { restored: false, state: { state: 'expired', readonlyUntil: null }, reason: '包签名校验失败' });
    const result = await s.service.setLicense('com.acme.paid', 'blob');
    expect(s.registry.updateLicense).toHaveBeenCalled();
    expect(result).toMatchObject({ status: 'license_expired', restored: false, reason: '包签名校验失败' });
  });

  it('an invalid license throws before anything is written', async () => {
    verify.mockImplementation(() => { throw new Error('License does not match this app'); });
    const s = setup('license_expired', { restored: true });
    await expect(s.service.setLicense('com.acme.paid', 'bad')).rejects.toThrow('does not match');
    expect(s.registry.updateLicense).not.toHaveBeenCalled();
    expect(s.runtime!.restore).not.toHaveBeenCalled();
  });

  it('an already expired (but genuine) license is stored without restoring', async () => {
    expired.mockReturnValue(true);
    const s = setup('license_expired', { restored: true });
    const result = await s.service.setLicense('com.acme.paid', 'old');
    expect(result).toMatchObject({ status: 'license_expired', restored: false, expired: true });
    expect(s.runtime!.restore).not.toHaveBeenCalled();
  });

  it('active apps only get the new license stored (renewal before expiry)', async () => {
    const s = setup('active', { restored: true });
    expect(await s.service.setLicense('com.acme.paid', 'blob')).toMatchObject({ status: 'active', restored: false });
    expect(s.runtime!.restore).not.toHaveBeenCalled();
  });

  it('without the runtime (direct construction) keeps the legacy behaviour: status flips to active', async () => {
    const s = setup('license_expired');
    expect(await s.service.setLicense('com.acme.paid', 'blob')).toMatchObject({ status: 'active', restored: true });
    expect(s.registry.updateStatus).toHaveBeenCalledWith('com.acme.paid', 'active');
  });

  it('verifyForImport rejects expired licenses and passes through verification errors', async () => {
    const s = setup('active');
    await expect(s.service.verifyForImport('com.acme.paid', 'blob')).resolves.toMatchObject({ expiresAt: expect.any(String) });
    expired.mockReturnValue(true);
    await expect(s.service.verifyForImport('com.acme.paid', 'blob')).rejects.toThrow('过期');
    verify.mockImplementation(() => { throw new Error('Not an app license'); });
    await expect(s.service.verifyForImport('com.acme.paid', 'blob')).rejects.toThrow('Not an app license');
  });
});
