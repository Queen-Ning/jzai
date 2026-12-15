#!/usr/bin/env node
/**
 * 隔离插件运行平台的发行自检（MC16 / 企业套件 T-P-23-C15）。在主台目录执行（需先 nest build）：
 *   node scripts/sandbox-smoke.js
 * 步骤：核对 runner 转译器文件的 sha256 → 以权限模型拉起 runner（自检不可读主台配置、不能写文件、
 * 不能起子进程）→ 准备随发行附带的纯函数组件 → 调用 echo 与 upper → 停止。全程不下载任何东西。
 * 成功时输出一行 JSON 并以 0 退出，否则以 1 退出。
 */
const fs = require('fs');
const path = require('path');

const mainRoot = path.resolve(__dirname, '..');
const dist = path.join(mainRoot, 'dist', 'platform', 'sandbox');

async function main() {
  const { SandboxRunnerClient, verifyRunnerIntegrity } = require(path.join(dist, 'runner-client.js'));
  const { RUNNER_METHODS } = require(path.join(dist, 'runner', 'runner-protocol.js'));
  const report = { platform: process.platform, arch: process.arch, node: process.version };

  const integrity = verifyRunnerIntegrity();
  if (integrity) throw new Error(`integrity: ${integrity}`);
  report.integrity = 'ok';

  const client = new SandboxRunnerClient({
    maxInstances: () => 1,
    runnerMemoryMb: () => 256,
    onBridge: async () => ({ tag: 'err', val: JSON.stringify({ code: 'PLUGIN_BRIDGE_UNAVAILABLE', message: 'smoke' }) }),
    onLog: () => undefined,
    onEvent: () => undefined,
    onRestarted: async () => undefined,
    log: (level, message) => { if (level !== 'log') console.error(message); },
    probeReadPaths: () => [path.join(mainRoot, 'config')],
  });
  try {
    let t = Date.now();
    await client.ensureStarted();
    report.startMs = Date.now() - t;
    const hello = client.status().hello;
    report.permissionModel = hello.permissionModel;
    report.transpiler = hello.transpiler;
    report.abi = hello.abi;

    const bytes = new Uint8Array(fs.readFileSync(path.join(dist, '__fixtures__', 'pure.wasm')));
    t = Date.now();
    await client.request(RUNNER_METHODS.prepare, { handle: 'smoke', bytes, mode: 'pure', memoryBytes: 16 * 1048576 }, { timeoutMs: 120000 });
    report.prepareMs = Date.now() - t;
    const base = { handle: 'smoke', pool: 'smoke', cpuMs: 2000, timeoutMs: 5000, maxOutputBytes: 1048576, maxBridgeReplyBytes: 0 };
    const echo = await client.request(RUNNER_METHODS.invoke, { ...base, call: 'c1', entry: 'echo', input: '"hello"' }, { timeoutMs: 10000 });
    const upper = await client.request(RUNNER_METHODS.invoke, { ...base, call: 'c2', entry: 'upper', input: '"abc"' }, { timeoutMs: 10000 });
    if (!echo.ok || echo.output !== '"hello"') throw new Error(`echo: ${JSON.stringify(echo)}`);
    if (!upper.ok || upper.output !== '"ABC"') throw new Error(`upper: ${JSON.stringify(upper)}`);
    report.invoke = 'ok';
    console.log(JSON.stringify(report));
  } finally {
    await client.stop('smoke');
  }
}

main().then(() => process.exit(0), err => {
  console.error(`sandbox smoke failed: ${err && err.message ? err.message : err}`);
  process.exit(1);
});
