/**
 * 47 T-A-19：应用的一次性公开下载 —— handler 返回值的解析与响应头；manifest downloads.handler 的校验
 * （DOWNLOAD_HANDLER_UNKNOWN、DOWNLOADS_NOT_FIRST_PARTY）。路由本身见 app-store.controller.spec.ts。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppValidatorService } from '../validators/app-validator.service';
import { AppManifestSchema } from '../validators/manifest.schema';
import {
  DOWNLOAD_MAX_BYTES,
  DOWNLOAD_TOKEN_FORMAT,
  downloadHeaders,
  parseDownloadResult,
  safeFilename,
} from './app-download';

describe('parseDownloadResult / downloadHeaders', () => {
  it('accepts Buffer, Uint8Array, JSON-serialized Buffer and base64 data', () => {
    const want = Buffer.from('hello');
    const serialized: unknown = JSON.parse(JSON.stringify(want));
    for (const data of [
      want,
      new Uint8Array(want),
      serialized,
      want.toString('base64'),
    ]) {
      expect(
        parseDownloadResult({
          data,
          contentType: 'application/gzip',
          filename: 'x.tar.gz',
        }),
      ).toEqual({
        data: want,
        contentType: 'application/gzip',
        filename: 'x.tar.gz',
      });
    }
  });

  it('rejects results without usable data or over the size limit', () => {
    for (const out of [
      null,
      undefined,
      'x',
      1,
      {},
      { data: 1 },
      { data: 'not base64!' },
      { data: { type: 'Buffer' } },
    ]) {
      expect(parseDownloadResult(out)).toBeUndefined();
    }
    expect(
      parseDownloadResult({ data: Buffer.alloc(DOWNLOAD_MAX_BYTES + 1) }),
    ).toBeUndefined();
  });

  it('sanitizes the file name and content type (no header injection)', () => {
    expect(safeFilename('../../etc/passwd')).toBe('_.._etc_passwd');
    expect(safeFilename('a"b\r\nSet-Cookie: x')).toBe('a_b__Set-Cookie__x');
    expect(safeFilename(undefined)).toBe('download');
    expect(safeFilename('...')).toBe('download');
    const f = parseDownloadResult({
      data: Buffer.from('x'),
      contentType: 'text/plain\r\nX-Evil: 1',
    })!;
    expect(f.contentType).toBe('application/octet-stream');
    expect(f.filename).toBe('download');
    expect(
      parseDownloadResult({
        data: Buffer.from('x'),
        contentType: 'text/plain; charset=utf-8',
      })!.contentType,
    ).toBe('text/plain; charset=utf-8');
    expect(downloadHeaders(f)).toEqual({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': 'attachment; filename="download"',
      'Content-Length': '1',
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    });
  });

  it('token format: base64url, 16 to 128 characters', () => {
    expect(DOWNLOAD_TOKEN_FORMAT.test('A'.repeat(43))).toBe(true);
    for (const t of [
      '',
      'short',
      'a'.repeat(129),
      `${'a'.repeat(20)}/x`,
      `${'a'.repeat(20)}.x`,
      `${'a'.repeat(20)}%2F`,
    ])
      expect(DOWNLOAD_TOKEN_FORMAT.test(t)).toBe(false);
  });
});

async function validatorCodes(manifest: unknown): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-downloads-'));
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'dist', 'index.js'),
      'class DlProbe { static forApp() { return {}; } }\nexports.DlProbe = DlProbe;\n',
    );
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
    const report = await new AppValidatorService().validate(
      dir,
      new Set(),
      new Set(),
      new Set(),
      new Set(),
      new Set(),
      new Set(),
    );
    return report.criticals.map((r) => r.code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const manifest = (appId: string, downloads?: unknown) => ({
  manifestVersion: '1.0',
  appId,
  shortName: 'dl-probe',
  nsPrefix: 'dl',
  name: { zh: '下载探针' },
  version: '1.0.0',
  backend: {
    entry: 'dist/index.js',
    module: 'DlProbe',
    controllers: [
      {
        class: 'Requirements',
        handlers: ['Requirements.skillArchive', 'Requirements.skillFiles'],
      },
    ],
  },
  ...(downloads !== undefined ? { downloads } : {}),
});

describe('manifest downloads.handler（47 T-A-19）', () => {
  it('is part of the manifest schema', () => {
    expect(
      AppManifestSchema.parse(
        manifest('io.jzai.dl', { handler: 'Requirements.skillArchive' }),
      ).downloads,
    ).toEqual({ handler: 'Requirements.skillArchive' });
    expect(
      AppManifestSchema.safeParse(manifest('io.jzai.dl', { handler: 1 }))
        .success,
    ).toBe(false);
  });

  it('accepts a declared handler of a first-party app, and manifests without downloads', async () => {
    expect(
      await validatorCodes(
        manifest('io.jzai.dl', { handler: 'Requirements.skillArchive' }),
      ),
    ).toEqual([]);
    expect(await validatorCodes(manifest('io.jzai.dl'))).toEqual([]);
  });

  it('reports DOWNLOAD_HANDLER_UNKNOWN for an undeclared or malformed handler', async () => {
    expect(
      await validatorCodes(
        manifest('io.jzai.dl', { handler: 'Requirements.other' }),
      ),
    ).toEqual(['DOWNLOAD_HANDLER_UNKNOWN']);
    expect(
      await validatorCodes(manifest('io.jzai.dl', { handler: 'constructor' })),
    ).toEqual(['DOWNLOAD_HANDLER_UNKNOWN']);
  });

  it('reports DOWNLOADS_NOT_FIRST_PARTY for a third-party app', async () => {
    expect(
      await validatorCodes(
        manifest('com.acme.dl', { handler: 'Requirements.skillArchive' }),
      ),
    ).toEqual(['DOWNLOADS_NOT_FIRST_PARTY']);
  });
});
