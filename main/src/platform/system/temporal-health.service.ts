import { Injectable } from '@nestjs/common';
import * as net from 'net';
import { AppConfigService } from '../../config/app-config.service';
import { parseTemporalAddress, resolveTemporalSettings } from './temporal-config';

export interface TemporalHealth {
  enabled: boolean;
  address: string;
  /** 未启用时为 null；启用时为 TCP 探测结果 */
  reachable: boolean | null;
  latencyMs?: number;
  error?: string;
  checkedAt: string;
}

export const TEMPORAL_PROBE_TIMEOUT_MS = 3000;

/** 对 host:port 做一次 TCP 连接探测（只确认端口可达，不发 gRPC 请求） */
export function probeTcp(
  host: string,
  port: number,
  timeoutMs = TEMPORAL_PROBE_TIMEOUT_MS,
): Promise<{ ok: true; latencyMs: number } | { ok: false; error: string }> {
  const started = Date.now();
  return new Promise(resolve => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (result: { ok: true; latencyMs: number } | { ok: false; error: string }) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(result);
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => finish({ ok: true, latencyMs: Date.now() - started }));
    socket.once('timeout', () => finish({ ok: false, error: `连接超时（${timeoutMs}ms）` }));
    socket.once('error', (err: NodeJS.ErrnoException) => finish({ ok: false, error: err.code ?? err.message }));
  });
}

@Injectable()
export class TemporalHealthService {
  constructor(private readonly config: AppConfigService) {}

  settings() {
    return resolveTemporalSettings(this.config.getSystemConfig());
  }

  async check(): Promise<TemporalHealth> {
    const { enabled, address } = this.settings();
    const checkedAt = new Date().toISOString();
    if (!enabled) return { enabled, address, reachable: null, checkedAt };
    const target = parseTemporalAddress(address);
    if (!target) return { enabled, address, reachable: false, error: '地址格式应为 host:port', checkedAt };
    const result = await probeTcp(target.host, target.port);
    return result.ok
      ? { enabled, address, reachable: true, latencyMs: result.latencyMs, checkedAt }
      : { enabled, address, reachable: false, error: result.error, checkedAt };
  }
}
