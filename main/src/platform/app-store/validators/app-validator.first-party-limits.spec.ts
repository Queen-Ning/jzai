/**
 * MC17（T-P-24 补充，T-S1-01 发现）：校验器的包体积检查与解包使用同样的两档上限。
 * 企业套件签名包有约 7600 个文件，解包后若仍按 5000 个文件检查会被 TOO_MANY_FILES 拒绝。
 * 用测试密钥签名（经 APP_PACKAGE_PUBLIC_KEY 覆盖公钥）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createHash, generateKeyPairSync, sign } from 'crypto';

jest.setTimeout(120_000);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');

function canonical(files: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(files).sort()) sorted[k] = files[k];
  return JSON.stringify({ files: sorted });
}

/** 写出一个解包后的目录：manifest、README、后端入口与 count 个小文件；signWith 为 null 时不签名 */
function packageDir(appId: string, count: number, signWith: typeof privateKey | null = privateKey, tamper?: (files: Record<string, string>) => void): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-validate-'));
  const files: Record<string, string> = {
    'manifest.json': JSON.stringify({
      manifestVersion: '1.0', appId, shortName: 'fp-test', nsPrefix: 'fpt', name: { zh: '首方上限测试' }, version: '1.0.0',
      backend: { entry: 'dist/backend/index.js', module: 'FpModule' },
    }),
    'README.md': 'x'.repeat(220),
    'dist/backend/index.js': 'class FpModule { static forApp() { return {}; } }\nexports.FpModule = FpModule;\n',
  };
  for (let i = 0; i < count; i++) files[`node_modules/p${Math.floor(i / 100)}/f${i}.js`] = `module.exports=${i};`;
  const hashes: Record<string, string> = {};
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
    hashes[rel] = createHash('sha256').update(content).digest('hex');
  }
  if (signWith) {
    tamper?.(hashes);
    const signature = sign(null, Buffer.from(canonical(hashes), 'utf-8'), signWith).toString('base64');
    fs.writeFileSync(path.join(dir, 'PACKAGE-SIGNATURE.json'), JSON.stringify({ files: hashes, signature }));
  }
  return dir;
}

describe('validator package size limits follow MC17', () => {
  let Validator: typeof import('./app-validator.service').AppValidatorService;
  let sig: typeof import('../services/package-signature.service');
  const dirs: string[] = [];

  beforeAll(() => {
    jest.resetModules();
    process.env.APP_PACKAGE_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    Validator = require('./app-validator.service').AppValidatorService;
    sig = require('../services/package-signature.service');
  });
  afterAll(() => {
    delete process.env.APP_PACKAGE_PUBLIC_KEY;
  });
  afterEach(() => {
    for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
  });

  async function codes(dir: string): Promise<string[]> {
    dirs.push(dir);
    const report = await new Validator().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
    return report.criticals.map(c => c.code);
  }

  it('accepts a signed first-party package with 7600 files', async () => {
    const result = await codes(packageDir('io.jzai.fptest', 7600));
    expect(result).not.toContain('TOO_MANY_FILES');
    expect(result).toEqual([]);
  });

  it('keeps 5000 files for an unsigned first-party package', async () => {
    expect(await codes(packageDir('io.jzai.fptest', 5100, null))).toContain('TOO_MANY_FILES');
  });

  it('keeps 5000 files for a signed third-party package', async () => {
    expect(await codes(packageDir('com.acme.fptest', 5100))).toContain('TOO_MANY_FILES');
  });

  it('keeps 5000 files when the signature or the file list does not match', async () => {
    expect(await codes(packageDir('io.jzai.fptest', 5100, other.privateKey))).toContain('TOO_MANY_FILES');
    expect(await codes(packageDir('io.jzai.fptest', 5100, privateKey, h => { h['node_modules/extra.js'] = '0'.repeat(64); }))).toContain('TOO_MANY_FILES');
    expect(await codes(packageDir('io.jzai.fptest', 5100, privateKey, h => { delete h['node_modules/p0/f0.js']; }))).toContain('TOO_MANY_FILES');
    expect(await codes(packageDir('io.jzai.fptest', 5100, privateKey, h => { h['manifest.json'] = '0'.repeat(64); }))).toContain('TOO_MANY_FILES');
  });

  it('rejects a signed first-party package above 20000 files', async () => {
    const result = await codes(packageDir('io.jzai.fptest', 20001));
    expect(result).toContain('TOO_MANY_FILES');
  });

  it('isFirstPartySignedTree mirrors the archive pre-check conditions', () => {
    const dir = packageDir('io.jzai.fptest', 3);
    dirs.push(dir);
    const rel = ['manifest.json', 'README.md', 'dist/backend/index.js', 'node_modules/p0/f0.js', 'node_modules/p0/f1.js', 'node_modules/p0/f2.js', 'PACKAGE-SIGNATURE.json'];
    expect(sig.isFirstPartySignedTree(dir, rel)).toBe(true);
    expect(sig.isFirstPartySignedTree(dir, [...rel, 'dist/extra.js'])).toBe(false);
    expect(sig.isFirstPartySignedTree(dir, rel.slice(1))).toBe(false);
    fs.writeFileSync(path.join(dir, 'PACKAGE-SIGNATURE.json'), 'not json');
    expect(sig.isFirstPartySignedTree(dir, rel)).toBe(false);
  });
});
