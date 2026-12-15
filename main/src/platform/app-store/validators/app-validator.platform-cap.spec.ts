/**
 * T-P-17（MC13）：platform:*（platform:temporal 等平台组件通道）只开放给首方包，第三方声明为 critical。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppValidatorService } from './app-validator.service';

function manifest(appId: string, platformCapabilities?: string[]) {
  return {
    manifestVersion: '1.0',
    appId,
    shortName: 'cap-test',
    nsPrefix: 'ct',
    name: { zh: '平台能力测试包' },
    version: '1.0.0',
    ...(platformCapabilities ? { platformCapabilities } : {}),
  };
}

async function criticals(m: unknown): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-platcap-'));
  try {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
    const report = await new AppValidatorService().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
    return report.criticals.map(r => r.code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('platform:* 首方门控（MC13 / T-P-17）', () => {
  // T-P-17-C03
  it('C03: third-party manifest declaring platform:temporal is critical PLATFORM_CAP_NOT_FIRST_PARTY', async () => {
    expect(await criticals(manifest('com.acme.flow', ['platform:temporal']))).toEqual(['PLATFORM_CAP_NOT_FIRST_PARTY']);
  });

  it('first-party manifest may declare platform:temporal', async () => {
    expect(await criticals(manifest('io.jzai.flow', ['platform:temporal']))).toEqual([]);
  });

  // T-P-23-C01：第三方声明 platform:sandbox 为 critical，只有首方宿主可以声明
  it('C01 (T-P-23): any platform:* capability is first-party only, including platform:sandbox (MC16)', async () => {
    expect(await criticals(manifest('com.acme.flow', ['platform:sandbox']))).toEqual(['PLATFORM_CAP_NOT_FIRST_PARTY']);
    expect(await criticals(manifest('io.jzai.esuite', ['platform:sandbox']))).toEqual([]);
  });

  it('reports appstore:* and platform:* separately for a third-party manifest', async () => {
    const codes = await criticals(manifest('com.acme.flow', ['appstore:host', 'platform:temporal']));
    expect(codes.sort()).toEqual(['DEV_CAP_NOT_FIRST_PARTY', 'PLATFORM_CAP_NOT_FIRST_PARTY']);
  });

  it('other capabilities (e.g. connections) are not affected', async () => {
    expect(await criticals(manifest('com.acme.flow', ['connections']))).toEqual([]);
    expect(await criticals(manifest('com.acme.flow'))).toEqual([]);
  });
});
