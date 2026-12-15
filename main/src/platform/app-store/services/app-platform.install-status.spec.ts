/**
 * T-S1-01 发现：开发 MCP 的 jd_install_app（stageAndInstall、installFromUpload）返回安装后的实际状态。
 * requiresLicense 而没有有效许可证的应用装好后是 license_expired（MC11），以前固定返回 active。
 */
import * as fs from 'fs';
import * as path from 'path';
import { AppPlatformService } from './app-platform.service';

function setup(finalStatus: string | null) {
  const install = { installFromStage: jest.fn(async () => undefined) };
  const moduleRef = { get: jest.fn(() => install) };
  const registry = { findOne: jest.fn(async () => (finalStatus ? { appId: 'io.jzai.paid', status: finalStatus } : null)) };
  const uploads = { consume: jest.fn(() => '/tmp/pkg.jzapp'), release: jest.fn() };
  const manifest = JSON.stringify({ appId: 'io.jzai.paid', version: '1.0.0' });
  const archives = { extract: jest.fn(async (_pkg: string, dir: string) => fs.writeFileSync(path.join(dir, 'manifest.json'), manifest)) };
  const none = {} as any;
  const platform = new AppPlatformService(moduleRef as any, registry as any, none, none, none, none, none, none, uploads as any, archives as any);
  return { platform: platform as any, install, registry, manifest };
}

describe('dev MCP install returns the real status', () => {
  it('installFromUpload reports license_expired for a licensed app without a license', async () => {
    const s = setup('license_expired');
    await expect(s.platform.installFromUpload('upl_1')).resolves.toEqual({ appId: 'io.jzai.paid', status: 'license_expired' });
    expect(s.install.installFromStage).toHaveBeenCalled();
    expect(s.registry.findOne).toHaveBeenCalledWith('io.jzai.paid');
  });

  it('stageAndInstall reports the registry status', async () => {
    const s = setup('active');
    await expect(s.platform.stageAndInstall({ 'manifest.json': s.manifest })).resolves.toEqual({ appId: 'io.jzai.paid', status: 'active' });
    const expired = setup('license_expired');
    await expect(expired.platform.stageAndInstall({ 'manifest.json': expired.manifest })).resolves.toEqual({ appId: 'io.jzai.paid', status: 'license_expired' });
  });

  it('falls back to active when the registry has no row (previous behaviour)', async () => {
    const s = setup(null);
    await expect(s.platform.installFromUpload('upl_2')).resolves.toEqual({ appId: 'io.jzai.paid', status: 'active' });
  });
});
