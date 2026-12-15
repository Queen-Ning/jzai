/**
 * 已安装应用的状态推导（无依赖，供 app-store 与 panel 共用，避免两处各写一份规则）。
 *
 * - licenseStateOf：MC11（T-P-18）由注册表记录推导授权状态；
 * - hostAppIdOf：MC02 托管应用以 manifest.tags 中的 `hosted-by:{宿主 appId}` 标记宿主（MC12 / T-P-19 入口随宿主状态显示）。
 */
import type { InstalledApp } from './services/app-registry.service';
import { AppLicenseSnapshot, VALID_LICENSE } from './runtime/process/protocol';

export const HOSTED_BY_TAG_PREFIX = 'hosted-by:';

/** 由注册表记录推导授权状态：非 license_expired 为 valid；只读期未满为 readonly；否则 expired */
export function licenseStateOf(app: Pick<InstalledApp, 'status' | 'licenseReadonlyUntil'>, now = Date.now()): AppLicenseSnapshot {
  if (app.status !== 'license_expired') return { ...VALID_LICENSE };
  const until = app.licenseReadonlyUntil ? new Date(app.licenseReadonlyUntil) : null;
  if (until && until.getTime() > now) return { state: 'readonly', readonlyUntil: until.toISOString() };
  return { state: 'expired', readonlyUntil: null };
}

/** 应用当前可用（可打开面板）：active，或授权到期但仍在只读期内（MC11/MC12） */
export function isAppUsable(app: Pick<InstalledApp, 'status' | 'licenseReadonlyUntil'>, now = Date.now()): boolean {
  if (app.status === 'active') return true;
  return app.status === 'license_expired' && licenseStateOf(app, now).state === 'readonly';
}

/** manifest.tags 中第一个 `hosted-by:X` 的 X；不是托管应用时返回 undefined */
export function hostAppIdOf(tags: unknown): string | undefined {
  if (!Array.isArray(tags)) return undefined;
  for (const tag of tags) {
    if (typeof tag === 'string' && tag.startsWith(HOSTED_BY_TAG_PREFIX) && tag.length > HOSTED_BY_TAG_PREFIX.length) {
      return tag.slice(HOSTED_BY_TAG_PREFIX.length);
    }
  }
  return undefined;
}
