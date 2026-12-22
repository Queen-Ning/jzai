// 把 kubai-icons 的 CDN 产物复制到 public/kubai-icons，供运行时按名加载（见 src/lib/kubai-loaders/）。
// 官方 DynamicIcon 的装载器内含 5345 个静态 import()，会让 Turbopack 生成 5300+ chunk，
// 构建从约 1 分钟膨胀到 8 分钟并耗尽内存；改为运行时按名 fetch 后，构建图只含实际引用的图标。
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const webRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const src = join(webRoot, 'node_modules/kubai-icons/dist/cdn');
const dest = join(webRoot, 'public/kubai-icons');
const stampPath = join(dest, '.version');

const pkgVersion = JSON.parse(readFileSync(join(webRoot, 'node_modules/kubai-icons/package.json'), 'utf8')).version;
if (existsSync(stampPath) && readFileSync(stampPath, 'utf8').trim() === pkgVersion) {
  console.log(`[kubai-icons] public/kubai-icons 已是最新（v${pkgVersion}），跳过复制`);
  process.exit(0);
}

rmSync(dest, { recursive: true, force: true });
cpSync(src, dest, { recursive: true });
writeFileSync(stampPath, pkgVersion + '\n');
console.log(`[kubai-icons] 已复制 CDN 图标到 public/kubai-icons（v${pkgVersion}）`);
