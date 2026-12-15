/**
 * 独立进程运行时的子进程入口（MC09）。由父进程以 fork(entry, [], { serialization: 'advanced' }) 拉起，
 * 随主台编译发布；应用自带的依赖从应用安装目录的 node_modules 按 Node 常规解析。
 *
 * 未捕获异常与未处理的 Promise 拒绝：记录到父进程日志，发 fatal 通知后退出（由父进程按退避重启）。
 */
import { RpcChannel, fromParentProcess } from '../rpc-channel';
import { HOST_METHODS } from '../protocol';
import { ChildAppHost } from './app-host';

function main(): void {
  if (typeof process.send !== 'function') {
    // 不是由父进程以 IPC 方式拉起：直接退出，避免作为普通脚本误运行
    console.error('app-host-entry must be started by the platform with an IPC channel');
    process.exit(2);
  }
  const rpc = new RpcChannel(fromParentProcess(), { defaultTimeoutMs: 30_000 });

  let exiting = false;
  const exit = (code: number) => {
    if (exiting) return;
    exiting = true;
    // 给 IPC 一点时间把最后的回复与通知发出去
    setTimeout(() => process.exit(code), 20).unref();
  };

  const fatal = (kind: string, err: unknown) => {
    const message = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
    try {
      rpc.notify(HOST_METHODS.fatal, { kind, message });
    } catch {
      /* ignore */
    }
    console.error(`[app-host] ${kind}: ${message}`);
    exit(1);
  };
  process.on('uncaughtException', err => fatal('uncaughtException', err));
  process.on('unhandledRejection', reason => fatal('unhandledRejection', reason));
  // 父进程断开：没有人再管理本进程，直接退出
  process.on('disconnect', () => exit(0));

  new ChildAppHost(rpc, {
    loadPiAi: async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const { loadPiAi } = require('../../../../../pi') as typeof import('../../../../../pi');
      return loadPiAi();
    },
    onShutdown: () => exit(0),
  });
}

main();
