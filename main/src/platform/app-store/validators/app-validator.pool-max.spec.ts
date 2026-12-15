/**
 * T-P-03（MC03）：database.poolMax 上限。第三方包最多 5（POOL_MAX_NOT_FIRST_PARTY），首方包最多 20（manifest schema）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppValidatorService, FIRST_PARTY_POOL_MAX, THIRD_PARTY_POOL_MAX } from './app-validator.service';
import { AppManifestSchema } from './manifest.schema';

function manifest(appId: string, database?: Record<string, unknown>) {
  return {
    manifestVersion: '1.0',
    appId,
    shortName: 'pool-test',
    nsPrefix: 'pl',
    name: { zh: '连接池测试包' },
    version: '1.0.0',
    ...(database ? { database: { schemaName: 'app_pool_test', ...database } } : {}),
  };
}

async function codes(m: unknown): Promise<{ criticals: string[]; all: string[] }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-pool-'));
  try {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
    const report = await new AppValidatorService().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
    return { criticals: report.criticals.map(r => r.code), all: report.all.map((r: any) => r.code) };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('database.poolMax 上限（MC03 / T-P-03）', () => {
  it('limits are 5 for third-party and 20 for first-party apps', () => {
    expect(THIRD_PARTY_POOL_MAX).toBe(5);
    expect(FIRST_PARTY_POOL_MAX).toBe(20);
  });

  // T-P-03-C01
  it('C01: third-party poolMax=5 passes', async () => {
    const { criticals } = await codes(manifest('com.acme.pool', { poolMax: 5 }));
    expect(criticals).toEqual([]);
  });

  // T-P-03-C02
  it('C02: third-party poolMax=6 is critical POOL_MAX_NOT_FIRST_PARTY', async () => {
    const { criticals } = await codes(manifest('com.acme.pool', { poolMax: 6 }));
    expect(criticals).toEqual(['POOL_MAX_NOT_FIRST_PARTY']);
  });

  it('third-party poolMax=20 is rejected the same way', async () => {
    const { criticals } = await codes(manifest('com.acme.pool', { poolMax: 20 }));
    expect(criticals).toEqual(['POOL_MAX_NOT_FIRST_PARTY']);
  });

  // T-P-03-C03
  it('C03: first-party poolMax=20 passes', async () => {
    const { criticals } = await codes(manifest('io.jzai.pool', { poolMax: 20 }));
    expect(criticals).toEqual([]);
  });

  // T-P-03-C04
  it('C04: first-party poolMax=21 fails the schema (Zod max 20)', async () => {
    const { criticals } = await codes(manifest('io.jzai.pool', { poolMax: 21 }));
    expect(criticals).toEqual(['MANIFEST_INVALID']);
    const parsed = AppManifestSchema.safeParse(manifest('io.jzai.pool', { poolMax: 21 }));
    expect(parsed.success).toBe(false);
    expect(parsed.success ? '' : parsed.error.issues[0].path.join('.')).toBe('database.poolMax');
  });

  it('default poolMax (3) and apps without a database are not flagged', async () => {
    expect((await codes(manifest('com.acme.pool', {}))).all).not.toContain('POOL_MAX_NOT_FIRST_PARTY');
    expect((await codes(manifest('com.acme.pool'))).all).not.toContain('POOL_MAX_NOT_FIRST_PARTY');
    expect(AppManifestSchema.parse(manifest('com.acme.pool', {})).database?.poolMax).toBe(3);
  });

  it('poolMax 0 and non-integers still fail the schema', () => {
    for (const bad of [0, -1, 2.5]) {
      expect(AppManifestSchema.safeParse(manifest('io.jzai.pool', { poolMax: bad })).success).toBe(false);
    }
  });
});
