/**
 * runner 进程的拉起参数、文件校验与隔离自检（MC16 / T-P-23）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { SandboxRunnerClient, buildRunnerSpawnSpec, runnerPaths, verifyRunnerIntegrity } from './runner-client';
import { VENDOR_DIR } from './runner/transpiler';

jest.setTimeout(60_000);

describe('runner 拉起参数（MC16 / T-P-23）', () => {
  it('starts node with the permission model, read-only access to compiled code and an empty environment', () => {
    const spec = buildRunnerSpawnSpec({ runnerMemoryMb: 256 });
    const { codeRoot, mainRoot } = runnerPaths();
    expect(spec.command).toBe(process.execPath);
    expect(spec.args).toEqual(expect.arrayContaining([
      '--permission', `--allow-fs-read=${codeRoot}`, `--allow-fs-read=${path.join(mainRoot, 'package.json')}`,
      '--allow-worker', '--disallow-code-generation-from-strings', '--max-old-space-size=256',
    ]));
    expect(spec.args.some(a => a.startsWith('--allow-fs-write') || a.startsWith('--allow-child-process') || a === '--allow-addons' || a === '--allow-wasi')).toBe(false);
    expect(spec.args.some(a => a === `--allow-fs-read=${path.join(mainRoot, 'config')}`)).toBe(false);
    // 源码方式（jest）只多出 ts-node 所需的依赖与 tsconfig 读取，以及 TS_NODE_PROJECT
    expect(Object.keys(spec.env).filter(k => k !== 'SystemRoot')).toEqual(['TS_NODE_PROJECT']);
  });

  it('verifies the shipped transpiler files and reports a tampered copy', () => {
    expect(verifyRunnerIntegrity()).toBeNull();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jz-sbx-'));
    try {
      for (const f of fs.readdirSync(VENDOR_DIR)) fs.copyFileSync(path.join(VENDOR_DIR, f), path.join(tmp, f));
      fs.appendFileSync(path.join(tmp, 'wasi-stub.mjs'), '\n// changed\n');
      expect(verifyRunnerIntegrity(tmp)).toBe('sha256 mismatch for wasi-stub.mjs');
      fs.rmSync(path.join(tmp, 'js-component-bindgen-component.core2.wasm'));
      expect(verifyRunnerIntegrity(tmp)).toMatch(/missing js-component-bindgen-component.core2.wasm|sha256 mismatch/);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('the running runner cannot read the platform config, workspace or home directory, write files or spawn processes', async () => {
    const mainRoot = runnerPaths().mainRoot;
    const probes = [path.join(mainRoot, 'config'), path.join(mainRoot, 'config', 'models.json'), path.join(mainRoot, 'workspace'), os.homedir(), '/etc/passwd'];
    const client = new SandboxRunnerClient({
      maxInstances: () => 1,
      runnerMemoryMb: () => 128,
      onBridge: async () => ({ tag: 'err', val: '{}' }),
      onLog: () => undefined,
      onEvent: () => undefined,
      onRestarted: async () => undefined,
      log: () => undefined,
      probeReadPaths: () => probes,
    });
    try {
      await client.ensureStarted();
      const hello = client.status().hello!;
      expect(hello.permissionModel).toBe(true);
      expect(hello.self.canWrite).toBe(false);
      expect(hello.self.canSpawn).toBe(false);
      expect(Object.values(hello.self.readable)).toEqual(probes.map(() => false));
      // macOS 会给每个进程加上 __CF_USER_TEXT_ENCODING（文本编码，不是机密）
      expect(hello.self.envKeys.filter(k => k !== '__CF_USER_TEXT_ENCODING')).toEqual(['TS_NODE_PROJECT']);
    } finally {
      await client.stop('test');
    }
  });

  it('refuses to use a runner whose self-check shows a readable sensitive path', async () => {
    const client = new SandboxRunnerClient({
      maxInstances: () => 1,
      runnerMemoryMb: () => 128,
      onBridge: async () => ({ tag: 'err', val: '{}' }),
      onLog: () => undefined,
      onEvent: () => undefined,
      onRestarted: async () => undefined,
      log: () => undefined,
      // 源码目录本身对 runner 可读：用它模拟「敏感路径可读」
      probeReadPaths: () => [runnerPaths().codeRoot],
    });
    await expect(client.ensureStarted()).rejects.toThrow(/isolation check failed/);
    expect(client.status().state).toBe('degraded');
    await client.stop('test');
  });
});
