import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { AppRegistryService, InstalledApp } from './app-registry.service';
import { PackageSignatureService } from './package-signature.service';
import { AppAuditService, AuditAction } from './app-audit.service';
import type { AppActivationService } from './app-activation.service';
import { DynamicModuleLoader } from '../runtime/dynamic-module.loader';
import { AppLicenseSnapshot, VALID_LICENSE } from '../runtime/process/protocol';
import { DynamicToolProviderRegistry } from '../../../agent/tool-bridge/dynamic-tool-provider.registry';
import { isFirstPartyAppId } from '../first-party';
import { licenseStateOf } from '../app-state';
import type { AppManifest } from '../validators/manifest.schema';

export const LICENSE_SWEEP_INTERVAL_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface EffectiveLicensePolicy {
  onExpired: 'deactivate' | 'readonly';
  readonlyDays: number;
}

/** manifest.licensePolicy 的生效值：readonly 只对首方且 readonlyDays > 0 生效，否则按 deactivate */
export function effectiveLicensePolicy(manifest: AppManifest | null | undefined): EffectiveLicensePolicy {
  const p = manifest?.licensePolicy;
  const days = Math.max(0, Math.min(90, Math.floor(p?.readonlyDays ?? 0)));
  if (p?.onExpired === 'readonly' && days > 0 && manifest && isFirstPartyAppId(manifest.appId)) {
    return { onExpired: 'readonly', readonlyDays: days };
  }
  return { onExpired: 'deactivate', readonlyDays: 0 };
}

// licenseStateOf 移到无依赖的 app-state.ts（T-P-19 的应用入口也要用），这里保留导出供既有调用方
export { licenseStateOf };

export type LicenseRestoreResult =
  | { restored: true; state: AppLicenseSnapshot }
  | { restored: false; state: AppLicenseSnapshot; reason: string };

/**
 * 订阅授权与运行联动（MC11，企业套件 T-P-18）。
 *
 * - 到期（→ license_expired）：策略 deactivate 时停用后端（reason 'license'）；策略 readonly 时写只读期截止时间、
 *   后端保持运行并通知应用 onLicenseChange('readonly')，期满由 sweep() 停用。从未有过许可证的应用直接停用。
 * - 恢复（→ active）：先复查包完整性；通过后清除只读期，后端仍在运行时通知 onLicenseChange('valid')，
 *   已停用时重新激活；不通过时状态退回 license_expired 并记录原因。
 * - 内存状态表供 invoke 与 ToolBridge 低成本查询；主台启动时由 activateAll 经 shouldActivate() 筛选。
 *
 * AppActivationService 经 ModuleRef 惰性取得（activation → app-platform → license → 本服务，构造注入会成环）。
 */
@Injectable()
export class AppLicenseRuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AppLicenseRuntimeService.name);
  private readonly states = new Map<string, AppLicenseSnapshot>();
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly registry: AppRegistryService,
    private readonly signatures: PackageSignatureService,
    private readonly loader: DynamicModuleLoader,
    @Optional() private readonly moduleRef?: ModuleRef,
    @Optional() private readonly audit?: AppAuditService,
  ) {}

  /** 工具注册表在 AgentModule 中，跨模块惰性取得（与 AppActivationService 的做法一致） */
  private toolRegistry(): DynamicToolProviderRegistry | undefined {
    try {
      return this.moduleRef?.get(DynamicToolProviderRegistry, { strict: false });
    } catch {
      return undefined;
    }
  }

  onModuleInit(): void {
    this.timer = setInterval(() => {
      void this.sweep().catch(err => this.logger.warn(`license sweep failed: ${err?.message ?? err}`));
    }, LICENSE_SWEEP_INTERVAL_MS);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 当前授权状态（未登记的应用视为 valid） */
  getState(appId: string): AppLicenseSnapshot {
    return { ...(this.states.get(appId) ?? VALID_LICENSE) };
  }

  /** 到期且不在只读期：invoke 返回 403 APP_LICENSE_EXPIRED，工具返回同码 */
  isBlocked(appId: string): boolean {
    return this.states.get(appId)?.state === 'expired';
  }

  /** 主台启动：登记全部应用的状态，返回是否应激活（active，或 license_expired 且只读期未满） */
  shouldActivate(app: InstalledApp, now = Date.now()): boolean {
    if (app.status !== 'active' && app.status !== 'license_expired') return false;
    const snapshot = licenseStateOf(app, now);
    this.setState(app.appId, snapshot);
    return snapshot.state !== 'expired';
  }

  /**
   * 注册表状态已改为 `to` 之后调用，让运行状态跟上。返回生效后的状态。
   * to 为 license_expired：按策略停用或进入只读期；to 为 active：复查完整性后恢复。
   */
  async applyStatus(appId: string, from: string | undefined, to: 'active' | 'license_expired'): Promise<AppLicenseSnapshot> {
    const app = await this.registry.findOne(appId);
    if (!app) return this.getState(appId);
    if (to === 'license_expired') return this.expire(app, from);
    const result = await this.restore(app);
    return result.state;
  }

  /**
   * 恢复为 active（续订、审计判定有效时）：复查包完整性，通过则改注册表状态并恢复运行。
   * 不通过时注册表保持（或退回）license_expired，并记录原因。
   */
  async restore(app: InstalledApp): Promise<LicenseRestoreResult> {
    const integrity = this.checkIntegrity(app);
    if (!integrity.ok) {
      if (app.status !== 'license_expired') await this.registry.updateStatus(app.appId, 'license_expired');
      const state = licenseStateOf({ ...app, status: 'license_expired' });
      this.setState(app.appId, state);
      await this.auditLog(app.appId, 'license_restore_blocked', { reason: integrity.reason });
      this.logger.warn(`App ${app.appId} license is valid but package integrity check failed: ${integrity.reason}`);
      return { restored: false, state, reason: integrity.reason };
    }
    if (app.status !== 'active') await this.registry.updateStatus(app.appId, 'active');
    if (app.licenseReadonlyUntil) await this.registry.updateLicenseReadonlyUntil(app.appId, null);
    const state = { ...VALID_LICENSE };
    this.setState(app.appId, state);
    if (this.loader.isLoaded(app.appId)) {
      this.loader.notifyLicenseChange(app.appId, state);
    } else if (app.installDir) {
      await this.activation().activateApp(app.appId, app.installDir, app.manifest);
    }
    await this.auditLog(app.appId, 'license_restored', {});
    this.logger.log(`App ${app.appId} license restored`);
    return { restored: true, state };
  }

  /** 每小时：只读期已满的应用停用后端 */
  async sweep(now = Date.now()): Promise<string[]> {
    const stopped: string[] = [];
    for (const app of await this.registry.findAll()) {
      if (app.status !== 'license_expired') continue;
      const snapshot = licenseStateOf(app, now);
      const wasReadonly = this.states.get(app.appId)?.state === 'readonly';
      if (snapshot.state === 'expired' && (wasReadonly || this.loader.isLoaded(app.appId))) {
        await this.deactivate(app.appId, 'readonly_period_ended');
        stopped.push(app.appId);
      }
    }
    return stopped;
  }

  private async expire(app: InstalledApp, from: string | undefined): Promise<AppLicenseSnapshot> {
    const policy = effectiveLicensePolicy(app.manifest);
    // 只读期只给「曾有过许可证、之后到期」的应用；从未授权（安装时无许可证）直接停用
    if (policy.onExpired === 'readonly' && app.licenseBlob) {
      let until = app.licenseReadonlyUntil ? new Date(app.licenseReadonlyUntil) : null;
      if (!until) {
        until = new Date(Date.now() + policy.readonlyDays * DAY_MS);
        await this.registry.updateLicenseReadonlyUntil(app.appId, until);
      }
      if (until.getTime() > Date.now()) {
        const state: AppLicenseSnapshot = { state: 'readonly', readonlyUntil: until.toISOString() };
        const changed = this.states.get(app.appId)?.state !== 'readonly';
        this.setState(app.appId, state);
        if (changed) {
          this.loader.notifyLicenseChange(app.appId, state);
          await this.auditLog(app.appId, 'license_readonly', { from: from ?? null, readonlyUntil: state.readonlyUntil });
          this.logger.log(`App ${app.appId} license expired — read-only until ${state.readonlyUntil}`);
        }
        return state;
      }
    }
    await this.deactivate(app.appId, policy.onExpired === 'readonly' && app.licenseBlob ? 'readonly_period_ended' : 'expired');
    return this.getState(app.appId);
  }

  private async deactivate(appId: string, cause: string): Promise<void> {
    this.setState(appId, { state: 'expired', readonlyUntil: null });
    if (this.loader.isLoaded(appId)) {
      await this.activation().deactivateApp(appId, 'license');
    }
    await this.auditLog(appId, 'license_deactivated', { cause });
    this.logger.log(`App ${appId} license expired — backend deactivated (${cause})`);
  }

  /** 复查包完整性：签名无效不通过；安装时验过签而现在缺签名文件也不通过；无签名的第三方包不拦截 */
  checkIntegrity(app: InstalledApp): { ok: true } | { ok: false; reason: string } {
    if (!app.installDir) return { ok: false, reason: '安装目录缺失' };
    const result = this.signatures.verifyDirectory(app.installDir);
    if (result.status === 'invalid') return { ok: false, reason: `包签名校验失败：${result.detail ?? '未知原因'}` };
    if (result.status === 'unsigned' && app.signatureVerified) return { ok: false, reason: '安装时已验签的包缺少签名文件' };
    return { ok: true };
  }

  private setState(appId: string, state: AppLicenseSnapshot): void {
    if (state.state === 'valid') this.states.delete(appId);
    else this.states.set(appId, { ...state });
    this.toolRegistry()?.setLicenseBlocked(appId, state.state === 'expired');
  }

  private activation(): AppActivationService {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { AppActivationService: Cls } = require('./app-activation.service');
    const activation = this.moduleRef?.get(Cls, { strict: false });
    if (!activation) throw new Error('AppActivationService is not available');
    return activation;
  }

  private async auditLog(appId: string, action: AuditAction, payload: Record<string, unknown>): Promise<void> {
    try {
      await this.audit?.log(appId, action, null, payload);
    } catch (err: any) {
      this.logger.warn(`license audit log failed for ${appId}: ${err?.message ?? err}`);
    }
  }
}
