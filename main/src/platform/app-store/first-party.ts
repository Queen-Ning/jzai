/**
 * 首方应用号（MC10、T-P-15）：一次切换为 io.jzai.*，没有过渡期与兼容逻辑。
 *
 * - 首方判定只认 io.jzai.*；
 * - com.jianzhi.* / com.menhu.* 为保留命名空间，安装与升级都被拒绝；
 * - 旧号 app-store、jz-devtools 在主台启动时退役（BuiltinAppSeedService.retireLegacyApps），
 *   以新号重新分发、用户重装（31 F2 v2.1）。
 */

export const FIRST_PARTY_APP_ID = /^io\.jzai\./;

export const RESERVED_APP_ID_NAMESPACE = /^com\.(jianzhi|menhu)\./;

/** 主台启动时退役的旧号首方应用；其他旧号应用（如 com.menhu.drawing.dimtuner）不动（00 Q11） */
export const RETIRED_FIRST_PARTY_APPS: readonly string[] = Object.freeze([
  'com.jianzhi.app-store',
  'com.jianzhi.jz-devtools',
]);

/** 提示与错误文案中引用保留命名空间时统一用这个字符串，旧前缀只出现在本文件 */
export const RESERVED_NAMESPACE_LABEL = 'com.jianzhi.* / com.menhu.*';

export function isFirstPartyAppId(appId: unknown): boolean {
  return typeof appId === 'string' && FIRST_PARTY_APP_ID.test(appId);
}

export function isReservedAppId(appId: unknown): boolean {
  return typeof appId === 'string' && RESERVED_APP_ID_NAMESPACE.test(appId);
}
