-- MC11（企业套件 T-P-18）：应用授权到期后的只读期截止时间。
-- 只读期只开放给声明 licensePolicy.onExpired = 'readonly' 的首方应用；为空表示不在只读期。
ALTER TABLE jz_installed_apps ADD COLUMN IF NOT EXISTS license_readonly_until TIMESTAMPTZ;
