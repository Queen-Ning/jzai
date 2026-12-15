/**
 * T-P-18（MC11）：licensePolicy.onExpired "readonly"（到期后仍运行后端的只读期）只开放给首方包。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppValidatorService } from './app-validator.service';

function manifest(appId: string, licensePolicy?: unknown) {
  return {
    manifestVersion: '1.0',
    appId,
    shortName: 'lic-test',
    nsPrefix: 'lt',
    name: { zh: '授权策略测试包' },
    version: '1.0.0',
    requiresLicense: true,
    ...(licensePolicy !== undefined ? { licensePolicy } : {}),
  };
}

async function criticals(m: unknown): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-licpol-'));
  try {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
    const report = await new AppValidatorService().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
    return report.criticals.map(r => r.code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('licensePolicy 首方门控（MC11 / T-P-18）', () => {
  // T-P-18-C07
  it('C07: third-party manifest with onExpired "readonly" is critical LICENSE_POLICY_NOT_FIRST_PARTY', async () => {
    expect(await criticals(manifest('com.acme.paid', { onExpired: 'readonly', readonlyDays: 30 })))
      .toEqual(['LICENSE_POLICY_NOT_FIRST_PARTY']);
  });

  it('first-party manifest may declare onExpired "readonly"', async () => {
    expect(await criticals(manifest('io.jzai.esuite', { onExpired: 'readonly', readonlyDays: 30 }))).toEqual([]);
  });

  it('onExpired "deactivate" (or no licensePolicy) is allowed for third-party packages', async () => {
    expect(await criticals(manifest('com.acme.paid', { onExpired: 'deactivate' }))).toEqual([]);
    expect(await criticals(manifest('com.acme.paid'))).toEqual([]);
  });

  it('readonlyDays outside 0..90 is rejected by the manifest schema', async () => {
    const codes = await criticals(manifest('io.jzai.esuite', { onExpired: 'readonly', readonlyDays: 91 }));
    expect(codes).not.toContain('LICENSE_POLICY_NOT_FIRST_PARTY');
    expect(codes.length).toBeGreaterThan(0);
  });
});
