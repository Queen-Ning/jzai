#!/usr/bin/env node
/**
 * 重新生成 T-P-23 的测试制品（开发者工具，测试与发行都不运行它；生成的 .wasm 已提交）。
 *
 * 需要：Rust（rustup target add wasm32-unknown-unknown）与 @bytecodealliance/jco-transpile 0.22.0
 * （只用其中的 wasm-tools 组件把 core 模块包成组件、把 WAT 转成二进制）：
 *   npm install --prefix /tmp/jco @bytecodealliance/jco-transpile@0.22.0
 *   JCO_TRANSPILE_DIR=/tmp/jco/node_modules/@bytecodealliance/jco-transpile node build-fixtures.mjs
 *
 * 输出：bridged.wasm、pure.wasm（plugin/ 的 Rust 源码）与 wat/*.wat 对应的 .wasm，以及 SHA256SUMS。
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const jcoDir = process.env.JCO_TRANSPILE_DIR;
if (!jcoDir) {
  console.error('set JCO_TRANSPILE_DIR to the @bytecodealliance/jco-transpile package directory');
  process.exit(2);
}
const { tools, $init } = await import(pathToFileURL(path.join(jcoDir, 'vendor', 'wasm-tools.js')).href);
await $init;

const plugin = path.join(here, 'plugin');
const coreOut = path.join(plugin, 'target', 'wasm32-unknown-unknown', 'release', 'jz_sandbox_fixture.wasm');
const outputs = {};
for (const [name, args] of [['bridged', []], ['pure', ['--features', 'pure']]]) {
  execFileSync('cargo', ['build', '--release', '--target', 'wasm32-unknown-unknown', ...args], { cwd: plugin, stdio: 'inherit' });
  outputs[`${name}.wasm`] = tools.componentNew(readFileSync(coreOut), undefined);
}
for (const file of readdirSync(path.join(here, 'wat')).filter(f => f.endsWith('.wat')).sort()) {
  outputs[file.replace(/\.wat$/, '.wasm')] = tools.parse(readFileSync(path.join(here, 'wat', file), 'utf8'));
}
const sums = [];
for (const [file, bytes] of Object.entries(outputs)) {
  writeFileSync(path.join(here, file), bytes);
  sums.push(`${createHash('sha256').update(bytes).digest('hex')}  ${file}`);
}
writeFileSync(path.join(here, 'SHA256SUMS'), `${sums.join('\n')}\n`);
console.log(sums.join('\n'));
