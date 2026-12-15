/**
 * T-P-14：backend.runtime 'process'（独立进程运行时，MC09）的 manifest 与校验规则
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppValidatorService } from './app-validator.service';
import { AppManifestSchema as appManifestSchema } from './manifest.schema';

function manifest(appId: string, backend: Record<string, unknown>) {
  return {
    manifestVersion: '1.0',
    appId,
    shortName: 'proc-test',
    nsPrefix: 'pt',
    name: { zh: '独立进程测试包' },
    version: '1.0.0',
    backend: { entry: 'dist/backend/index.js', module: 'ProcModule', ...backend },
  };
}

async function validate(m: unknown, extraFiles: Record<string, string> = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-proc-'));
  const files: Record<string, string> = {
    'manifest.json': JSON.stringify(m),
    'README.md': 'x'.repeat(220),
    'dist/backend/index.js': 'class ProcModule { static forApp() { return {}; } }\nexports.ProcModule = ProcModule;\n',
    ...extraFiles,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  const report = await new AppValidatorService().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
  fs.rmSync(dir, { recursive: true, force: true });
  return report;
}

describe('backend.runtime process (MC09 / T-P-14)', () => {
  // T-P-14-C01
  it('rejects runtime "process" for a third-party appId', async () => {
    const report = await validate(manifest('com.acme.proc', { runtime: 'process' }));
    expect(report.criticals.map(r => r.code)).toContain('PROCESS_RUNTIME_NOT_FIRST_PARTY');
  });

  it('accepts runtime "process" for a first-party appId', async () => {
    const report = await validate(manifest('io.jzai.proc', { runtime: 'process', process: { memoryMb: 1536, shutdownGraceSec: 30 } }));
    expect(report.criticals.map(r => r.code)).not.toContain('PROCESS_RUNTIME_NOT_FIRST_PARTY');
    expect(report.criticals.map(r => r.code)).not.toContain('INVALID_MANIFEST');
  });

  it('does not flag in-process or unspecified runtime for third-party apps', async () => {
    for (const backend of [{}, { runtime: 'in-process' }]) {
      const report = await validate(manifest('com.acme.proc', backend));
      expect(report.criticals.map(r => r.code)).not.toContain('PROCESS_RUNTIME_NOT_FIRST_PARTY');
    }
  });

  // T-P-14-C02
  it('keeps the current behaviour for non-whitelisted pure JS dependencies (not checked)', async () => {
    const report = await validate(
      manifest('io.jzai.proc', { runtime: 'process' }),
      {
        'package.json': JSON.stringify({ dependencies: { '@temporalio/worker': '1.25.0', 'left-pad': '1.3.0' } }),
        'node_modules/left-pad/index.js': 'module.exports = s => s;\n',
      },
    );
    expect(report.criticals.map(r => r.code)).toEqual([]);
  });

  it('validates process limits in the manifest schema', () => {
    const ok = appManifestSchema.safeParse(manifest('io.jzai.p', { runtime: 'process', process: { memoryMb: 8192, heartbeatSec: 60, maxRestarts: 20, shutdownGraceSec: 120 } }));
    expect(ok.success).toBe(true);
    for (const bad of [{ memoryMb: 8193 }, { heartbeatSec: 61 }, { maxRestarts: 21 }, { shutdownGraceSec: 121 }, { memoryMb: 0 }]) {
      const res = appManifestSchema.safeParse(manifest('io.jzai.p', { runtime: 'process', process: bad }));
      expect(res.success).toBe(false);
    }
    expect(appManifestSchema.safeParse(manifest('io.jzai.p', { runtime: 'container' })).success).toBe(false);
  });
});
