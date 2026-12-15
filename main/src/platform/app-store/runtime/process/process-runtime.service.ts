/**
 * ProcessRuntimeService —— 管理全部独立进程应用后端（MC09、T-P-14）。
 *
 * DynamicModuleLoader 在 manifest `backend.runtime: 'process'` 时委托这里拉起与停止；
 * CompanionServiceManager 经 BACKEND_PROCESS_STATUS 读取降级状态，因此 invoke 与 ToolBridge
 * 的既有守卫对后端进程同样生效，`/api/app-store/apps/:appId/services` 也能看到后端进程。
 * 主台退出时的停止由 DynamicModuleLoader.onModuleDestroy 逐个 unload 完成，本服务不另设钩子。
 */
import { Injectable, Logger, Optional } from '@nestjs/common';
import { DbService } from '../../../../db/db.service';
import { AppLogService } from '../../services/app-log.service';
import type { BackendProcessStatusSource, CompanionStatus } from '../companion-service.manager';
import { AppProcessHost, AppProcessHostDeps, AppProcessSpec } from './app-process-host';
import type { HostContext } from './host-services';
import type { ProxyModuleRef } from './proxy-module-ref';
import type { AppLicenseSnapshot } from './protocol';

export const BACKEND_SERVICE_ID = 'backend';

@Injectable()
export class ProcessRuntimeService implements BackendProcessStatusSource {
  private readonly logger = new Logger(ProcessRuntimeService.name);
  private readonly hosts = new Map<string, AppProcessHost>();

  constructor(
    @Optional() private readonly db?: DbService,
    @Optional() private readonly logBuffer?: AppLogService,
  ) {}

  /** 拉起应用后端子进程；同一应用已在运行时先停止旧进程 */
  async start(
    spec: AppProcessSpec,
    host: HostContext,
    overrides: Partial<Omit<AppProcessHostDeps, 'host'>> = {},
  ): Promise<ProxyModuleRef> {
    const appId = spec.init.appId;
    const previous = this.hosts.get(appId);
    if (previous) await previous.stop('restart');
    const processHost = new AppProcessHost(spec, {
      host,
      log: (level, message) => this.log(appId, level, message),
      emit: (event, detail) => this.emit(appId, event, detail),
      ...overrides,
    });
    this.hosts.set(appId, processHost);
    try {
      return await processHost.start();
    } catch (err) {
      this.hosts.delete(appId);
      throw err;
    }
  }

  async stop(appId: string, reason: string): Promise<void> {
    const processHost = this.hosts.get(appId);
    if (!processHost) return;
    try {
      await processHost.stop(reason);
    } finally {
      this.hosts.delete(appId);
    }
  }

  has(appId: string): boolean {
    return this.hosts.has(appId);
  }

  /** 授权状态变化（MC11）：通知子进程，并更新重启时使用的 init 参数 */
  updateLicense(appId: string, license: AppLicenseSnapshot): void {
    this.hosts.get(appId)?.updateLicense(license);
  }

  isDegraded(appId: string): { degraded: boolean; reason?: string } {
    return this.hosts.get(appId)?.isDegraded() ?? { degraded: false };
  }

  listStatus(appId: string): CompanionStatus[] {
    const processHost = this.hosts.get(appId);
    if (!processHost) return [];
    const s = processHost.status();
    return [{
      serviceId: BACKEND_SERVICE_ID,
      runtime: 'process',
      status: s.state,
      detail: s.detail,
      restarts: s.restarts,
      pid: s.pid,
      rssMb: s.rssMb,
    }];
  }

  private log(appId: string, level: 'log' | 'warn' | 'error', message: string): void {
    this.logBuffer?.append(appId, level, message);
    if (level === 'error') this.logger.error(`[app:${appId}] ${message}`);
    else if (level === 'warn') this.logger.warn(`[app:${appId}] ${message}`);
  }

  private async emit(appId: string, event: string, detail: Record<string, unknown>): Promise<void> {
    if (!this.db) return;
    try {
      await this.db.query(
        `INSERT INTO jz_app_service_events (app_id, service_id, event, detail) VALUES ($1,$2,$3,$4)`,
        [appId, BACKEND_SERVICE_ID, event, JSON.stringify(detail)],
      );
    } catch (err: any) {
      this.logger.warn(`backend event persist failed (${appId}/${event}): ${err.message}`);
    }
  }
}
