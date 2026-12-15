/**
 * 进程监管的公共规则：伴随服务（CompanionServiceManager）与独立进程后端（AppProcessHost）共用。
 */

/** 第 attempt 次重启前的等待：1 秒起翻倍，上限 30 秒 */
export function restartBackoffMs(attempt: number): number {
  return Math.min(1000 * 2 ** (Math.max(attempt, 1) - 1), 30_000);
}

/** 已重启 restarts 次、上限 maxRestarts 时，是否还可以再试 */
export function canRestart(restarts: number, maxRestarts: number): boolean {
  return restarts < maxRestarts;
}

export const DEFAULT_MAX_RESTARTS = 5;
