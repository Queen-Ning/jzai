/**
 * 按角色复制应用授权（T-P-27，设置「角色与权限」）。
 * 「复制为新角色」（UserService.copyRole）与「从其他角色复制应用权限」（AppGrantService.copyRoleGrants）共用。
 * 必须在事务内调用：双写 jz_resource_grants 用保存点隔离，失败时只回滚双写，不影响 jz_app_grants。
 */

export interface Queryable {
  query(text: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export type RoleGrantCopyMode = 'merge' | 'replace';
export const ROLE_GRANT_COPY_MODES: readonly RoleGrantCopyMode[] = ['merge', 'replace'];

/**
 * 把来源角色在全部应用上的授权复制给目标角色。
 * - merge：保留目标角色已有授权，只补上缺少的（已有项的级别不变）；
 * - replace：先清空目标角色的全部应用授权，再复制。
 * 返回目标角色新增的授权条数。
 */
export async function copyRoleAppGrants(
  client: Queryable,
  sourceRoleId: string,
  targetRoleId: string,
  mode: RoleGrantCopyMode,
): Promise<number> {
  if (mode === 'replace') {
    await client.query(
      `DELETE FROM jz_app_grants WHERE target_type = 'role' AND target_id = $1`,
      [targetRoleId],
    );
  }
  const res = await client.query(
    `INSERT INTO jz_app_grants (app_id, permission_id, target_type, target_id, level)
     SELECT app_id, permission_id, 'role', $2, level
     FROM jz_app_grants
     WHERE target_type = 'role' AND target_id = $1 AND level <> 'none'
     ON CONFLICT (app_id, permission_id, target_type, target_id) DO NOTHING`,
    [sourceRoleId, targetRoleId],
  );
  await mirrorRoleAppGrants(client, targetRoleId);
  return res.rowCount ?? 0;
}

/** 让 jz_resource_grants 中该角色的应用授权与 jz_app_grants 一致（AUTHZ_DUAL_WRITE=0 时不写） */
export async function mirrorRoleAppGrants(client: Queryable, roleId: string): Promise<void> {
  if (process.env.AUTHZ_DUAL_WRITE === '0') return;
  await client.query('SAVEPOINT role_grant_mirror');
  try {
    await client.query(
      `DELETE FROM jz_resource_grants WHERE resource_type = 'app' AND target_type = 'role' AND target_id = $1`,
      [roleId],
    );
    await client.query(
      `INSERT INTO jz_resource_grants (resource_type, resource_id, sub_id, target_type, target_id, level, granted_by)
       SELECT 'app', app_id, permission_id, 'role', target_id, level, NULL
       FROM jz_app_grants
       WHERE target_type = 'role' AND target_id = $1 AND level <> 'none'
       ON CONFLICT (resource_type, resource_id, sub_id, target_type, target_id) DO UPDATE SET level = EXCLUDED.level`,
      [roleId],
    );
    await client.query('RELEASE SAVEPOINT role_grant_mirror');
  } catch {
    // 双写失败不阻断旧表语义（表缺失或约束异常时只保留 jz_app_grants）
    await client.query('ROLLBACK TO SAVEPOINT role_grant_mirror');
  }
}
