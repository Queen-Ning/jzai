/**
 * T-P-24：首方签名包的解包上限（MC17，Q25 选 b）。
 * 用测试密钥签名（经 APP_PACKAGE_PUBLIC_KEY 覆盖公钥），以真实 zip 验证两档上限的选择与回落。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { execFileSync } from 'child_process';
import { createHash, generateKeyPairSync, sign } from 'crypto';

jest.setTimeout(120_000);

const { privateKey, publicKey } = generateKeyPairSync('ed25519');
const other = generateKeyPairSync('ed25519');

type Entry = { name: string; data: Buffer };

function canonical(files: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const k of Object.keys(files).sort()) sorted[k] = files[k];
  return JSON.stringify({ files: sorted });
}

function envelopeFor(entries: Entry[], key = privateKey, extra: Record<string, unknown> = {}) {
  const files: Record<string, string> = {};
  for (const e of entries) files[e.name] = createHash('sha256').update(e.data).digest('hex');
  const signature = sign(null, Buffer.from(canonical(files), 'utf-8'), key).toString('base64');
  return { files, signature, ...extra };
}

/** 与打包器相同：写入暂存目录后用系统 zip 打包（含目录条目） */
async function zip(entries: Entry[], envelope?: unknown): Promise<string> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-archive-'));
  const staging = path.join(dir, 'staging');
  for (const e of entries) {
    const full = path.join(staging, e.name);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, e.data);
  }
  if (envelope !== undefined) fs.writeFileSync(path.join(staging, 'PACKAGE-SIGNATURE.json'), JSON.stringify(envelope));
  const out = path.join(dir, 'package.jzapp');
  execFileSync('zip', ['-qr1', out, '.'], { cwd: staging });
  fs.rmSync(staging, { recursive: true, force: true });
  return out;
}

function packageEntries(appId: string, smallFiles: number, bigFiles = 0, bigBytes = 0): Entry[] {
  const entries: Entry[] = [{ name: 'manifest.json', data: Buffer.from(JSON.stringify({ appId, version: '1.0.0' })) }];
  for (let i = 0; i < smallFiles; i++) {
    entries.push({ name: `node_modules/p${Math.floor(i / 100)}/f${i}.js`, data: Buffer.from(`module.exports=${i};`) });
  }
  for (let i = 0; i < bigFiles; i++) entries.push({ name: `native/lib${i}.node`, data: Buffer.alloc(bigBytes) });
  return entries;
}

describe('first-party signed archive limits (T-P-24)', () => {
  let mod: typeof import('./safe-archive.service');
  const roots: string[] = [];

  beforeAll(() => {
    jest.resetModules();
    process.env.APP_PACKAGE_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    mod = require('./safe-archive.service');
  });
  afterAll(() => {
    delete process.env.APP_PACKAGE_PUBLIC_KEY;
  });
  afterEach(() => {
    for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
  });

  async function extract(archive: string): Promise<string> {
    roots.push(path.dirname(archive));
    const dest = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-out-'));
    roots.push(dest);
    await new mod.SafeArchiveService().extract(archive, dest);
    return dest;
  }

  it('keeps the normal limits unchanged and defines the first-party limits', () => {
    expect(mod.APP_ARCHIVE_LIMITS).toMatchObject({ maxFiles: 5000, maxUncompressedBytes: 200 * 1048576, maxArchiveBytes: 200 * 1048576, maxEntryBytes: 100 * 1048576 });
    expect(mod.FIRST_PARTY_SIGNED_ARCHIVE_LIMITS).toMatchObject({ maxFiles: 20000, maxUncompressedBytes: 512 * 1048576, maxArchiveBytes: 200 * 1048576, maxEntryBytes: 100 * 1048576 });
  });

  // T-P-24-C01
  it('extracts a signed io.jzai.* package with 8600 entries and 255MB', async () => {
    const entries = packageEntries('io.jzai.test', 8596, 3, 85 * 1048576);
    const archive = await zip(entries, envelopeFor(entries));
    roots.push(path.dirname(archive));
    await expect(new mod.SafeArchiveService().selectLimits(archive)).resolves.toBe(mod.FIRST_PARTY_SIGNED_ARCHIVE_LIMITS);
    const dest = await extract(archive);
    expect(fs.statSync(path.join(dest, 'native/lib2.node')).size).toBe(85 * 1048576);
    expect(fs.existsSync(path.join(dest, 'node_modules/p85/f8595.js'))).toBe(true);
  });

  // T-P-24-C02
  it('applies the normal limits to an unsigned io.jzai.* package of the same size', async () => {
    const entries = packageEntries('io.jzai.test', 5100);
    await expect(extract(await zip(entries))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
  });

  // T-P-24-C03
  it('applies the normal limits when the signed package is not first-party', async () => {
    const entries = packageEntries('com.acme.x', 5100);
    await expect(extract(await zip(entries, envelopeFor(entries)))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
  });

  // T-P-24-C04
  it('applies the normal limits when the signed list was altered', async () => {
    const entries = packageEntries('io.jzai.test', 5100);
    const env = envelopeFor(entries);
    env.files['node_modules/p0/f0.js'] = '0'.repeat(64);
    await expect(extract(await zip(entries, env))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
    const wrongKey = envelopeFor(entries, other.privateKey);
    await expect(extract(await zip(entries, wrongKey))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
  });

  // T-P-24-C05
  it('applies the normal limits when the archive has a file outside the signed list, or misses one', async () => {
    const entries = packageEntries('io.jzai.test', 5100);
    const env = envelopeFor(entries);
    const extraFile = [...entries, { name: 'dist/extra.js', data: Buffer.from('x') }];
    await expect(extract(await zip(extraFile, env))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
    await expect(extract(await zip(entries.slice(0, -1), env))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
  });

  // T-P-24-C06
  it('applies the normal limits when manifest.json does not match its signed hash', async () => {
    const entries = packageEntries('io.jzai.test', 5100);
    const env = envelopeFor(entries);
    const swapped = entries.map(e => (e.name === 'manifest.json' ? { name: e.name, data: Buffer.from('{"appId":"io.jzai.other"}') } : e));
    await expect(extract(await zip(swapped, env))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
  });

  // T-P-24-C07
  it('rejects a signed first-party package above 20000 entries', async () => {
    const entries = packageEntries('io.jzai.test', 20001);
    await expect(extract(await zip(entries, envelopeFor(entries)))).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
  });

  // T-P-24-C08
  it('rejects a signed first-party package above 512MB uncompressed', async () => {
    const entries = packageEntries('io.jzai.test', 10, 6, 90 * 1048576);
    await expect(extract(await zip(entries, envelopeFor(entries)))).rejects.toThrow('APP_ARCHIVE_UNCOMPRESSED_TOO_LARGE');
  });

  // T-P-24-C09
  it('stops the pre-check when PACKAGE-SIGNATURE.json is larger than 8MB', async () => {
    const entries = packageEntries('io.jzai.test', 5100);
    const env = envelopeFor(entries, privateKey, { pad: 'x'.repeat(9 * 1048576) });
    const archive = await zip(entries, env);
    roots.push(path.dirname(archive));
    await expect(new mod.SafeArchiveService().selectLimits(archive)).resolves.toBe(mod.APP_ARCHIVE_LIMITS);
    await expect(extract(archive)).rejects.toThrow('APP_ARCHIVE_TOO_MANY_FILES');
  });

  // T-P-24-C10
  it('extracts a small third-party package exactly as before', async () => {
    const entries = packageEntries('com.acme.small', 20);
    const dest = await extract(await zip(entries));
    expect(JSON.parse(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf-8')).appId).toBe('com.acme.small');
  });
});
