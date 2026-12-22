/** MC19 应用开放接口：无依赖的类型与常量（auth 守卫与 user.service 也引用，避免循环） */

/** 凭据令牌的有效期（秒） */
export const OPEN_API_TOKEN_TTL_SEC = 3600;

/** 凭据令牌中的凭据（JWT 声明 oc） */
export interface OpenCredentialClaim {
  id: string;
  /** 凭据只能调用的应用 */
  appId: string;
  /** 应用自定的子范围（如企业套件的用户应用码） */
  scopeRef: string | null;
}
