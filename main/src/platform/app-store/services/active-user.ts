import type { DbService } from '../../../db/db.service';
import { createInvocationPrincipal, InvocationPrincipal } from '../runtime/invocation-principal';

/** 在职用户的身份与权限（角色权限、所属部门） */
export interface ActiveUser {
  id: string;
  name: string;
  roleId: string | null;
  departmentIds: string[];
  permissions: string[];
}

/**
 * 读取在职用户。用户不存在或 status = 'disabled' 时返回 null。
 * 开发 MCP 的签发人判定（MC01）与首方门面 host（MC02）共用。
 */
export async function loadActiveUser(db: Pick<DbService, 'query'>, userId: string): Promise<ActiveUser | null> {
  const { rows } = await db.query(
    `SELECT u.id, u.name, u.role_id, u.status, r.permissions
     FROM jz_users u LEFT JOIN jz_roles r ON r.id = u.role_id WHERE u.id = $1`, [userId]);
  const row = rows[0];
  if (!row || row.status === 'disabled') return null;
  const dm = await db.query(
    `SELECT department_id FROM jz_department_members WHERE user_id=$1`, [userId]);
  return {
    id: row.id,
    name: row.name,
    roleId: row.role_id ?? null,
    departmentIds: dm.rows.map((r: any) => r.department_id),
    permissions: row.permissions ?? [],
  };
}

/** 以用户的真实身份构造授权判定主体（type = 'user'） */
export function userPrincipalOf(user: ActiveUser, origin: string): InvocationPrincipal {
  return createInvocationPrincipal({
    type: 'user',
    principalId: `user:${user.id}`,
    userId: user.id,
    roleIds: user.roleId ? [user.roleId] : [],
    departmentIds: user.departmentIds,
    permissions: user.permissions,
    origin,
    issuedAt: Date.now(),
  });
}
