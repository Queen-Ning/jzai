-- MC19（企业套件 64 T-O-01）：应用开放接口。第三方服务端程序凭应用的访问凭据（client credentials）换取 1 小时的令牌，
-- 以集成账号的身份调用应用 manifest openApi.handlers 中声明的 handler；密钥只存 SHA-256 摘要，新建与轮换时只显示一次。

-- 集成账号：只用于凭据调用，不能用密码登录界面（UserService.login 拒绝）
ALTER TABLE jz_users ADD COLUMN IF NOT EXISTS is_integration BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS jz_app_open_credentials (
  id                    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- 开放接口的应用（凭据只能调用这个应用）
  app_id                TEXT NOT NULL,
  -- 应用自定的子范围（如企业套件的用户应用码）；主台不解释，随主体交给应用
  scope_ref             TEXT,
  name                  TEXT NOT NULL,
  client_id             TEXT NOT NULL,
  secret_hash           TEXT NOT NULL,
  secret_prefix         TEXT NOT NULL,
  -- 轮换后旧密钥在 previous_expires_at 之前仍可换取令牌
  previous_secret_hash  TEXT,
  previous_expires_at   TIMESTAMPTZ,
  user_id               TEXT NOT NULL REFERENCES jz_users(id) ON DELETE CASCADE,
  rate_limit            INTEGER NOT NULL DEFAULT 600 CHECK (rate_limit BETWEEN 1 AND 100000),
  status                TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active','revoked')),
  expires_at            TIMESTAMPTZ,
  created_by            TEXT,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  rotated_at            TIMESTAMPTZ,
  revoked_by            TEXT,
  revoked_at            TIMESTAMPTZ,
  last_used_at          TIMESTAMPTZ,
  CONSTRAINT uq_app_open_credentials_client UNIQUE (client_id)
);
CREATE INDEX IF NOT EXISTS idx_app_open_credentials_app ON jz_app_open_credentials (app_id, scope_ref, created_at DESC);
