/**
 * 拉起子进程的两个基础函数：最小环境变量与 fork 参数。T-P-14 的 AppProcessHost 在此之上做监管。
 */
import { ChildProcess, fork } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';

/**
 * 子进程只继承这些变量。都不是机密：
 * PATH、HOME、LANG、NODE_ENV（设计 31 F1 P8），另加时区、临时目录，以及 Windows 上
 * Node 运行所需的 SystemRoot 与用户目录。DATABASE_URL、JWT 密钥、模型密钥等一律不传。
 */
const INHERITED_ENV = [
  'PATH', 'HOME', 'LANG', 'LC_ALL', 'NODE_ENV', 'TZ',
  'TMPDIR', 'TEMP', 'TMP',
  'SystemRoot', 'SYSTEMROOT', 'windir', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'PATHEXT', 'ComSpec',
];

export function buildChildEnv(
  source: NodeJS.ProcessEnv = process.env,
  extra: Record<string, string> = {},
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of INHERITED_ENV) {
    const value = source[key];
    if (typeof value === 'string') env[key] = value;
  }
  return { ...env, ...extra };
}

export interface AppHostEntry {
  entry: string;
  execArgv: string[];
  /** 只在源码（ts-node）方式运行时需要的额外变量 */
  env: Record<string, string>;
}

/**
 * 子进程入口位置：编译后为同目录 child/app-host-entry.js；在源码中运行（jest、ts-node 开发）
 * 时为 .ts，经 ts-node 的 transpile-only 加载，并指定主台的 tsconfig。
 */
export function resolveAppHostEntry(): AppHostEntry {
  const isSource = __filename.endsWith('.ts');
  const entry = path.join(__dirname, 'child', `app-host-entry${isSource ? '.ts' : '.js'}`);
  if (!isSource) return { entry, execArgv: [], env: {} };
  const project = findTsconfig(__dirname);
  return {
    entry,
    execArgv: ['-r', require.resolve('ts-node/register/transpile-only')],
    env: project ? { TS_NODE_PROJECT: project } : {},
  };
}

function findTsconfig(start: string): string | undefined {
  let dir = start;
  for (;;) {
    const candidate = path.join(dir, 'tsconfig.json');
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

export interface ForkAppHostOptions {
  cwd: string;
  memoryMb?: number;
  /** 附加的环境变量（平台注入值） */
  env?: Record<string, string>;
  /** 环境变量来源，默认 process.env；只取白名单内的键 */
  envSource?: NodeJS.ProcessEnv;
  /** 默认 stdout、stderr 走管道，由调用方接入应用日志 */
  stdio?: 'pipe' | 'ignore' | 'inherit';
}

export function forkAppHost(options: ForkAppHostOptions): ChildProcess {
  const resolved = resolveAppHostEntry();
  const execArgv = [...resolved.execArgv];
  if (options.memoryMb) execArgv.push(`--max-old-space-size=${Math.floor(options.memoryMb)}`);
  const stdio = options.stdio ?? 'pipe';
  return fork(resolved.entry, [], {
    cwd: options.cwd,
    execArgv,
    serialization: 'advanced',
    env: buildChildEnv(options.envSource ?? process.env, { ...resolved.env, ...(options.env ?? {}) }),
    stdio: [stdio === 'inherit' ? 'inherit' : 'ignore', stdio, stdio, 'ipc'],
  });
}
