import { Injectable, Logger, NotFoundException, OnModuleInit } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import * as jwt from 'jsonwebtoken';
import { DbService } from '../db/db.service';
import { CacheService } from '../cache/cache.service';
import type { OpenCredentialClaim } from '../platform/app-store/services/open-api.types';
import { copyRoleAppGrants } from '../platform/app-store/services/role-app-grants';

const _securityLogger = new Logger('Security');
let JWT_SECRET = process.env.JWT_SECRET || '';
if (!JWT_SECRET) {
  if (process.env.NODE_ENV === 'production') {
    _securityLogger.error('JWT_SECRET 环境变量未设置，生产环境不允许启动！');
    process.exit(1);
  }
  // 开发环境：生成固定种子密钥（基于机器信息，重启不变）
  JWT_SECRET = crypto.createHash('sha256').update(`jz-dev-${require('os').hostname()}`).digest('hex');
  _securityLogger.warn('JWT_SECRET 未设置，使用开发环境密钥。生产环境请设置: JWT_SECRET=<你的密钥>');
}

/**
 * MC19 应用开放接口：签发凭据令牌（集成账号的身份，声明 oc 为凭据）。只由 AppOpenApiService 在核对凭据后调用。
 */
export function signOpenApiToken(params: {
  userId: string; email: string; username: string; roleId: string; permissions: readonly string[];
  credential: OpenCredentialClaim; expiresInSeconds: number;
}): string {
  return jwt.sign(
    {
      id: params.userId, email: params.email, username: params.username, roleId: params.roleId, permissions: params.permissions,
      oc: { id: params.credential.id, app: params.credential.appId, ref: params.credential.scopeRef },
    },
    JWT_SECRET, { expiresIn: params.expiresInSeconds },
  );
}

/** 令牌中的凭据声明（MC19）；不是凭据令牌或无效时为 null */
export function readOpenCredentialClaim(token: string): OpenCredentialClaim | null {
  try {
    const payload = jwt.verify(token, JWT_SECRET) as any;
    return openClaimOf(payload);
  } catch {
    return null;
  }
}

function openClaimOf(payload: any): OpenCredentialClaim | null {
  const oc = payload?.oc;
  if (!oc || typeof oc.id !== 'string' || typeof oc.app !== 'string') return null;
  return { id: oc.id, appId: oc.app, scopeRef: typeof oc.ref === 'string' ? oc.ref : null };
}

export const ALL_PERMISSIONS = [
  'chat:use',
  'kb:read', 'kb:write',
  'cw:view', 'cw:manage', 'cw:build',
  'dash:view', 'dash:view_all',
  // 设置面板分签权限（搭配 nav:settings 入口使用）
  'cfg:users', 'cfg:model', 'cfg:tools', 'cfg:timer', 'cfg:analytics', 'cfg:oem', 'cfg:appPerms', 'cfg:general', 'cfg:appearance',
  // 一级菜单导航权限（可单独授予/收回；存量角色由迁移 051 补齐原可见项，行为不变）
  'nav:skills', 'nav:connectors', 'nav:agents', 'nav:apps', 'nav:dashboard', 'nav:settings',
  'sys:admin',
] as const;

/**
 * 角色编辑器中可授予的权限项（getAllPermissions 返回此集合）。
 * 不含：chat:use（对话是登录用户的必需权限，创建/更新角色时自动附带，不作为授权项）；
 * kb:*（知识库已独立为 APP，走应用授权）；dash:*（看板无判定点）；
 * sys:admin（系统管理员只能由内置 admin 角色持有）。
 */
export const EDITABLE_PERMISSIONS = [
  'cw:view', 'cw:manage', 'cw:build',
  'nav:dashboard', 'nav:connectors', 'nav:skills', 'nav:agents', 'nav:apps', 'nav:settings',
  'cfg:users', 'cfg:model', 'cfg:tools', 'cfg:timer', 'cfg:analytics', 'cfg:oem', 'cfg:appPerms', 'cfg:general', 'cfg:appearance',
] as const;

/** 所有角色的必需权限：不作为授权项展示，创建/更新角色时自动附带，保证基础功能可用 */
const REQUIRED_PERMISSIONS: Permission[] = ['chat:use'];

export type Permission = typeof ALL_PERMISSIONS[number];

export interface Role {
  id: string; name: string; description: string; permissions: Permission[]; isSystem: boolean;
}

export interface UserPublic {
  id: string; name: string; username: string; email: string; role: Role; status: string; lastLoginAt?: string; passwordChanged?: boolean;
  /** MC19：集成账号（只用于应用开放接口，不能登录） */
  isIntegration?: boolean;
}

const DEFAULT_ROLES: Role[] = [
  { id: 'admin', name: '管理员', description: '拥有系统全部权限', permissions: [...ALL_PERMISSIONS], isSystem: true },
  { id: 'user', name: '普通用户', description: '使用对话、浏览知识库、查看数据仪表与应用',
    permissions: ['chat:use', 'kb:read', 'dash:view', 'nav:apps', 'nav:dashboard'], isSystem: true },
];

/** 内置角色 id：只读，不可修改/删除，新建角色只能以它们为继承基线 */
const BUILTIN_ROLE_IDS = ['admin', 'user'] as const;

/**
 * 角色可写入的权限：权限字典中除 sys:admin 外的全部项。
 * sys:admin 只能由内置 admin 角色持有，否则持有 cfg:users 的人可以给自定义角色写入 sys:admin 提权。
 */
export function assertGrantablePermissions(permissions: readonly string[]): void {
  if (!Array.isArray(permissions)) throw new Error('permissions 必须是数组');
  const valid = new Set<string>(ALL_PERMISSIONS);
  const invalid = permissions.filter(p => !valid.has(p));
  if (invalid.length > 0) throw new Error(`未知权限项: ${invalid.join(', ')}`);
  if (permissions.includes('sys:admin')) throw new Error('sys:admin 只能由内置管理员角色持有');
}

/** 新角色 id：名称（空白转下划线）加 base36 时间后缀 */
function roleIdOf(name: string): string {
  return name.toLowerCase().replace(/\s+/g, '_') + '_' + Date.now().toString(36).slice(-4);
}

/** 自动附带必需权限（如 chat:use），避免编辑角色时因授权项隐藏而被剔除 */
function withRequiredPermissions(perms: Permission[]): Permission[] {
  return Array.from(new Set([...REQUIRED_PERMISSIONS, ...perms]));
}

@Injectable()
export class UserService implements OnModuleInit {
  private readonly logger = new Logger(UserService.name);

  constructor(
    private readonly db: DbService,
    private readonly cache: CacheService,
  ) {}

  async onModuleInit() {
    await this.seedRoles();
    const { rows } = await this.db.query('SELECT COUNT(*) FROM jz_users');
    if (Number(rows[0].count) === 0) {
      const initPassword = crypto.randomBytes(8).toString('hex');
      await this.createUser('admin', 'admin@company.com', initPassword, 'admin', '管理员');
      // Mark admin password as NOT changed (will be set via wizard or forced on first login)
      await this.db.query("UPDATE jz_users SET password_changed = FALSE WHERE role_id = 'admin'");
      // Write initial password to a secure file as fallback
      const pwFile = require('path').join(process.cwd(), '.init-admin-password');
      require('fs').writeFileSync(pwFile, `admin@company.com:${initPassword}\n`, { mode: 0o600 });
      this.logger.warn(`初始管理员已创建 — 账号: admin@company.com，密码已写入 ${pwFile}`);

      // Ensure jz_installation row exists for setup tracking
      try {
        const { rows: instRows } = await this.db.query('SELECT COUNT(*) FROM jz_installation');
        if (Number(instRows[0].count) === 0) {
          // Honor installer-provided installation id so the installer's registration
          // and this instance share the same identity on the website.
          const instId = process.env.JIANZHI_INSTALLATION_ID || crypto.randomUUID();
          await this.db.query(
            `INSERT INTO jz_installation (id, edition, company_name, setup_phase)
             VALUES ($1, 'community', '未命名企业', 'pending')`,
            [instId],
          );
        }
      } catch (err: any) {
        this.logger.warn(`Init installation row failed: ${err.message}`);
      }
    }
  }

  private async seedRoles() {
    for (const r of DEFAULT_ROLES) {
      await this.db.query(
        `INSERT INTO jz_roles(id, name, description, permissions, is_system)
         VALUES($1,$2,$3,$4,$5) ON CONFLICT(id) DO NOTHING`,
        [r.id, r.name, r.description, r.permissions, r.isSystem],
      );
    }
  }

  // ===== Roles =====

  async listRoles(): Promise<Role[]> {
    const { rows } = await this.db.query('SELECT * FROM jz_roles ORDER BY is_system DESC, name');
    return rows.map(this.mapRole);
  }

  async getRole(id: string): Promise<Role | undefined> {
    const { rows } = await this.db.query('SELECT * FROM jz_roles WHERE id=$1', [id]);
    return rows[0] ? this.mapRole(rows[0]) : undefined;
  }

  /**
   * 新建角色：必须以某个内置角色为继承基线（baseRoleId ∈ {admin, user}），
   * permissions 可在基线之上自由增删（校验 ⊆ 权限字典）。
   */
  async createRole(name: string, description: string, permissions: Permission[], baseRoleId: string): Promise<Role> {
    if (!(BUILTIN_ROLE_IDS as readonly string[]).includes(baseRoleId)) {
      throw new Error('新建角色必须选择继承的内置角色（admin 或 user）');
    }
    assertGrantablePermissions(permissions);
    const perms = withRequiredPermissions(permissions);
    const id = roleIdOf(name);
    await this.db.query('INSERT INTO jz_roles(id,name,description,permissions,is_system) VALUES($1,$2,$3,$4,FALSE)', [id, name, description, perms]);
    return { id, name, description, permissions: perms, isSystem: false };
  }

  async updateRole(id: string, updates: { name?: string; description?: string; permissions?: Permission[] }): Promise<Role | null> {
    if ((BUILTIN_ROLE_IDS as readonly string[]).includes(id)) {
      throw new Error('内置角色不可修改');
    }
    const role = await this.getRole(id);
    if (!role) return null;
    if (updates.permissions !== undefined) assertGrantablePermissions(updates.permissions);
    const name = updates.name || role.name;
    const desc = updates.description || role.description;
    const perms = updates.permissions ? withRequiredPermissions(updates.permissions) : role.permissions;
    await this.db.query('UPDATE jz_roles SET name=$2, description=$3, permissions=$4 WHERE id=$1', [id, name, desc, perms]);
    return { ...role, name, description: desc, permissions: perms };
  }

  async deleteRole(id: string): Promise<boolean> {
    const role = await this.getRole(id);
    if (!role || role.isSystem) return false;
    const { rows } = await this.db.query('SELECT COUNT(*) FROM jz_users WHERE role_id=$1', [id]);
    if (Number(rows[0].count) > 0) return false;
    await this.purgeRoleGrants(id);
    await this.db.query('DELETE FROM jz_roles WHERE id=$1', [id]);
    return true;
  }

  /**
   * 复制为新角色（T-P-27）：平台权限（不含 sys:admin）与全部应用授权一并复制，在一个事务内完成。
   * 内置角色也可作为来源（复制内置「管理员」得到的是不含 sys:admin 的自定义角色）。
   */
  async copyRole(sourceId: string, name: string, description?: string): Promise<{ role: Role; appGrants: number }> {
    const source = await this.getRole(sourceId);
    if (!source) throw new NotFoundException('来源角色不存在');
    const trimmed = (name ?? '').trim();
    if (!trimmed) throw new Error('角色名称不能为空');
    const perms = withRequiredPermissions(source.permissions.filter(p => p !== 'sys:admin'));
    const desc = description ?? source.description ?? '';
    const id = roleIdOf(trimmed);
    const appGrants = await this.db.transaction(async client => {
      await client.query(
        'INSERT INTO jz_roles(id,name,description,permissions,is_system) VALUES($1,$2,$3,$4,FALSE)',
        [id, trimmed, desc, perms],
      );
      return copyRoleAppGrants(client, sourceId, id, 'merge');
    });
    return { role: { id, name: trimmed, description: desc, permissions: perms, isSystem: false }, appGrants };
  }

  /** 删除角色时清掉以它为对象的授权（多态引用无外键，不清会留下孤儿行）；单表失败不影响删除 */
  private async purgeRoleGrants(roleId: string): Promise<void> {
    const statements: Array<[string, string]> = [
      ['jz_app_grants', "DELETE FROM jz_app_grants WHERE target_type='role' AND target_id=$1"],
      ['jz_resource_grants', "DELETE FROM jz_resource_grants WHERE target_type='role' AND target_id=$1"],
    ];
    for (const [table, sql] of statements) {
      try {
        await this.db.query(sql, [roleId]);
      } catch (err: any) {
        this.logger.warn(`删除角色 ${roleId} 时清理 ${table} 失败: ${err?.message ?? err}`);
      }
    }
  }

  /** 角色编辑器可授予的权限项（EDITABLE_PERMISSIONS；chat:use 为必需权限自动附带，不展示） */
  getAllPermissions() {
    const labels: Record<string, string> = {
      'cw:view': '查看AI员工列表', 'cw:manage': '管理AI员工配置', 'cw:build': '构建AI员工镜像',
      'nav:dashboard': '查看数据仪表入口', 'nav:connectors': '查看连接入口', 'nav:skills': '查看技能入口',
      'nav:agents': '查看智能体入口', 'nav:apps': '查看应用入口', 'nav:settings': '进入设置面板',
      'cfg:users': '用户与组织', 'cfg:model': '模型', 'cfg:tools': '工具管理', 'cfg:timer': '定时任务',
      'cfg:analytics': '运营分析', 'cfg:oem': '三方扩展', 'cfg:appPerms': '应用权限', 'cfg:general': '系统通用', 'cfg:appearance': '系统外观',
    };
    return EDITABLE_PERMISSIONS.map(p => ({ id: p, module: p.split(':')[0], action: p.split(':')[1], label: labels[p] || p }));
  }

  // ===== Users =====

  async createUser(name: string, email: string, password: string, roleId: string = 'user', username?: string): Promise<UserPublic> {
    const id = crypto.randomUUID();  // 使用 UUID 避免并发 ID 碰撞
    const hash = await bcrypt.hash(password, 10);
    const uname = username || name;
    try {
      await this.db.query('INSERT INTO jz_users(id,name,username,email,password,role_id) VALUES($1,$2,$3,$4,$5,$6)', [id, name, uname, email, hash, roleId]);
    } catch (err: any) {
      if (err.code === '23505') {
        // email 唯一约束违规
        if (err.constraint === 'jz_users_email_key') throw new Error('邮箱已存在');
        // id 主键违规（理论上 UUID 不会碰撞，但防御性编程）
        if (err.constraint === 'jz_users_pkey') throw new Error('用户ID冲突，请重试');
      }
      throw err;
    }
    return (await this.getUser(id))!;
  }

  async login(account: string, password: string): Promise<{ token: string; accessToken: string; refreshToken: string; user: UserPublic; passwordChanged: boolean }> {
    const { rows } = await this.db.query('SELECT * FROM jz_users WHERE email=$1 OR name=$1', [account]);
    const user = rows[0];
    if (!user) throw new Error('用户不存在');
    if (user.status === 'disabled') throw new Error('账号已禁用');
    // MC19：集成账号只用于应用开放接口的凭据调用，不能登录
    if (user.is_integration) throw new Error('集成账号不能登录');
    if (!await bcrypt.compare(password, user.password)) throw new Error('密码错误');

    await this.db.query('UPDATE jz_users SET last_login_at=NOW() WHERE id=$1', [user.id]);
    const role = await this.getRole(user.role_id);
    const accessToken = this.signAccessToken(user, role);
    const refreshToken = await this.createRefreshToken(user.id, user.role_id);
    return { token: accessToken, accessToken, refreshToken, user: await this.mapUser(user), passwordChanged: user.password_changed !== false };
  }

  /** Sign a short-lived access token (2h) */
  signAccessToken(user: any, role?: Role | undefined): string {
    return jwt.sign(
      { id: user.id, email: user.email, username: user.username || user.name, roleId: user.role_id, permissions: role?.permissions || [] },
      JWT_SECRET, { expiresIn: '2h' },
    );
  }

  /**
   * Sign a CoWorker access token that includes coworkerId in the JWT claims.
   * Used by Windows CoWorker clients to authenticate LLM proxy calls without
   * requiring a separate X-Coworker-Id header.
   */
  signCoWorkerToken(user: any, coworkerId: string, role?: Role | undefined): string {
    return jwt.sign(
      {
        id: user.id,
        email: user.email,
        username: user.username || user.name,
        roleId: user.role_id,
        permissions: role?.permissions || [],
        coworkerId, // Include coworkerId in JWT for LLM proxy authentication
      },
      JWT_SECRET,
      { expiresIn: '2h' },
    );
  }

  /**
   * Sign a short-lived OEM access token for embedded third-party sessions.
   * Carries the scoped permission set + oem markers so guards can recognize and
   * further constrain it. Keeps JWT_SECRET encapsulated in this service.
   */
  signOemToken(params: {
    userId: string; email: string; username: string; roleId: string;
    permissions: Permission[]; appId: string; externalUid: string;
    expiresInSeconds?: number;
  }): string {
    return jwt.sign(
      {
        id: params.userId, email: params.email, username: params.username,
        roleId: params.roleId, permissions: params.permissions,
        oem: true, app_id: params.appId, external_uid: params.externalUid,
      },
      JWT_SECRET, { expiresIn: params.expiresInSeconds ?? 900 },
    );
  }

  /** Create a refresh token stored in Redis (7d). Returns empty string if Redis unavailable. */
  async createRefreshToken(userId: string, roleId: string): Promise<string> {
    if (!this.cache.isAvailable) return '';
    const refreshToken = crypto.randomBytes(48).toString('base64url');
    await this.cache.set(`refresh:${refreshToken}`, { userId, roleId, issuedAt: Date.now() }, 7 * 24 * 3600);
    return refreshToken;
  }

  /** Consume a refresh token (one-time use) and issue new pair */
  async consumeRefreshToken(refreshToken: string): Promise<{ accessToken: string; refreshToken: string } | null> {
    const data = await this.cache.get<{ userId: string; roleId: string }>(`refresh:${refreshToken}`);
    if (!data) return null;

    // Delete old token (rotation)
    await this.cache.del(`refresh:${refreshToken}`);

    const user = await this.getUser(data.userId);
    if (!user || user.status === 'disabled' || user.isIntegration) return null;

    const role = await this.getRole(user.role.id);
    const newAccessToken = this.signAccessToken({ id: user.id, email: user.email, username: user.username, role_id: user.role.id }, role);
    const newRefreshToken = await this.createRefreshToken(user.id, user.role.id);
    return { accessToken: newAccessToken, refreshToken: newRefreshToken };
  }

  /** Invalidate a refresh token (logout) */
  async revokeRefreshToken(refreshToken: string): Promise<void> {
    await this.cache.del(`refresh:${refreshToken}`);
  }

  verifyToken(token: string): UserPublic | null {
    try {
      const payload = jwt.verify(token, JWT_SECRET) as any;
      // Return from token payload (sync, no DB call)
      // Include additional JWT claims like coworkerId for downstream use
      const user: any = {
        id: payload.id,
        name: '',
        username: payload.username || '',
        email: payload.email,
        role: { id: payload.roleId, name: '', description: '', permissions: payload.permissions, isSystem: false },
        status: 'active'
      };
      // Forward additional claims from JWT (e.g., coworkerId for CoWorker clients)
      if (payload.coworkerId) user.coworkerId = payload.coworkerId;
      // MC19：凭据令牌带凭据（守卫只放行声明了 @OpenApiRoute 的路由）
      const open = openClaimOf(payload);
      if (open) user.openCredential = open;
      return user;
    } catch { return null; }
  }

  /** Decode OEM-specific claims from a token. Returns null if not an OEM token or invalid. */
  decodeOem(token: string): { appId: string; externalUid: string } | null {
    try {
      const payload = jwt.verify(token, JWT_SECRET) as any;
      if (!payload.oem || !payload.app_id) return null;
      return { appId: payload.app_id, externalUid: payload.external_uid || '' };
    } catch { return null; }
  }

  async verifyTokenFull(token: string): Promise<UserPublic | null> {
    try {
      const payload = jwt.verify(token, JWT_SECRET) as any;
      return await this.getUser(payload.id);
    } catch { return null; }
  }

  hasPermission(token: string, permission: Permission): boolean {
    try {
      const payload = jwt.verify(token, JWT_SECRET) as any;
      return payload.permissions?.includes(permission) || payload.permissions?.includes('sys:admin');
    } catch { return false; }
  }

  async listUsers(): Promise<UserPublic[]> {
    const { rows } = await this.db.query('SELECT * FROM jz_users ORDER BY created_at');
    return Promise.all(rows.map(u => this.mapUser(u)));
  }

  async getUser(id: string): Promise<UserPublic | null> {
    const { rows } = await this.db.query('SELECT * FROM jz_users WHERE id=$1', [id]);
    return rows[0] ? this.mapUser(rows[0]) : null;
  }

  async updateUser(id: string, updates: { name?: string; username?: string; password?: string; roleId?: string; status?: string }): Promise<UserPublic | null> {
    // 先确认用户存在 —— 否则 UPDATE 影响 0 行且返回 null，
    // 调用方（如首次登录强制改密）会把"未生效"误判为"修改成功"
    const existing = await this.getUser(id);
    if (!existing) throw new NotFoundException('用户不存在');
    // 使用事务确保所有更新的原子性
    return this.db.transaction(async (client) => {
      if (updates.name) await client.query('UPDATE jz_users SET name=$2 WHERE id=$1', [id, updates.name]);
      if (updates.username) await client.query('UPDATE jz_users SET username=$2 WHERE id=$1', [id, updates.username]);
      if (updates.roleId) await client.query('UPDATE jz_users SET role_id=$2 WHERE id=$1', [id, updates.roleId]);
      if (updates.status) await client.query('UPDATE jz_users SET status=$2 WHERE id=$1', [id, updates.status]);
      if (updates.password) {
        const hash = await bcrypt.hash(updates.password, 10);
        await client.query('UPDATE jz_users SET password=$2, password_changed=TRUE WHERE id=$1', [id, hash]);
      }
      // 事务提交后获取更新后的用户数据
      return this.getUser(id);
    });
  }

  /**
   * 删除用户。
   *
   * 这几张授权表用 target_id / grantee_id 存多态引用，没有外键约束，
   * `DELETE FROM jz_users` 不会级联，留下的是「指向已不存在用户」的孤儿行：
   * 授权页只能把 id 当名字显示（截图里那串 UUID 就是这么来的），
   * 而授权本身对谁都无效。所以删用户时顺手把授权一起清掉。
   * 表可能不存在（老版本库），单条失败不影响删除本身。
   */
  async deleteUser(id: string): Promise<boolean> {
    await this.purgeUserGrants(id);
    const { rowCount } = await this.db.query('DELETE FROM jz_users WHERE id=$1', [id]);
    return (rowCount || 0) > 0;
  }

  private async purgeUserGrants(userId: string): Promise<void> {
    const statements: Array<[string, string]> = [
      ['jz_app_grants', "DELETE FROM jz_app_grants WHERE target_type='user' AND target_id=$1"],
      ['jz_resource_grants', "DELETE FROM jz_resource_grants WHERE target_type='user' AND target_id=$1"],
      ['jz_kb_category_access', "DELETE FROM jz_kb_category_access WHERE grantee_type='user' AND grantee_id=$1"],
      ['jz_user_sidebar', 'DELETE FROM jz_user_sidebar WHERE user_id=$1'],
      ['jz_department_members', 'DELETE FROM jz_department_members WHERE user_id=$1'],
      ['jz_workgroup_members', 'DELETE FROM jz_workgroup_members WHERE user_id=$1'],
    ];
    for (const [table, sql] of statements) {
      try {
        await this.db.query(sql, [userId]);
      } catch (err: any) {
        this.logger.warn(`删除用户 ${userId} 时清理 ${table} 失败: ${err?.message ?? err}`);
      }
    }
  }

  private mapRole(row: any): Role {
    return { id: row.id, name: row.name, description: row.description, permissions: row.permissions || [], isSystem: row.is_system };
  }

  private async mapUser(row: any): Promise<UserPublic> {
    const role = await this.getRole(row.role_id) || DEFAULT_ROLES[1];
    return { id: row.id, name: row.name, username: row.username || row.name, email: row.email, role, status: row.status, lastLoginAt: row.last_login_at?.toISOString(), passwordChanged: row.password_changed !== false, ...(row.is_integration ? { isIntegration: true } : {}) };
  }

  // ===== User Profile Management (Revised: Reuse jz_users, only extend in jz_user_profiles) =====

  /**
   * 获取用户完整信息（包括扩展信息）
   */
  async getUserProfile(userId: string): Promise<any | null> {
    const { rows } = await this.db.query(`
      SELECT
        u.id, u.name, u.username, u.email, u.status, u.last_login_at, u.created_at,
        p.id as profile_id, p.phone, p.department, p.position, p.manager_id,
        p.preferences, p.version, p.is_first_fill, p.first_filled_at,
        p.created_at as profile_created_at, p.updated_at as profile_updated_at
      FROM jz_users u
      LEFT JOIN jz_user_profiles p ON u.id = p.user_id
      WHERE u.id = $1
    `, [userId]);

    if (rows.length === 0) return null;

    const row = rows[0];
    return {
      // 用户基本信息（来自jz_users）
      id: row.id,
      name: row.name,
      username: row.username,
      email: row.email,
      status: row.status,
      lastLoginAt: row.last_login_at,
      createdAt: row.created_at,

      // 扩展信息（来自jz_user_profiles）
      profileId: row.profile_id,
      phone: row.phone,
      department: row.department,
      position: row.position,
      managerId: row.manager_id,
      preferences: typeof row.preferences === 'string' ? JSON.parse(row.preferences) : (row.preferences || {}),
      version: row.version || 1,
      isFirstFill: row.is_first_fill || true,
      firstFilledAt: row.first_filled_at,
      profileUpdatedAt: row.profile_updated_at,
    };
  }

  /**
   * 更新用户信息
   * @param userId 用户ID
   * @param updates 更新内容（email更新jz_users，其他更新jz_user_profiles）
   * @param skipValidation 是否跳过验证
   */
  async updateUserProfile(
    userId: string,
    updates: {
      email?: string;
      name?: string;
      phone?: string;
      department?: string;
      position?: string;
      preferences?: Record<string, any>;
    },
    skipValidation = false,
  ): Promise<any> {
    return await this.db.transaction(async (client) => {
      // 1. 验证邮箱格式（如果要更新邮箱）
      if (updates.email) {
        if (!this.validateEmailFormat(updates.email)) {
          throw new Error('邮箱格式不正确');
        }
      }

      // 2. 更新jz_users表（email, name）
      if (updates.email || updates.name) {
        const userUpdates: string[] = [];
        const userValues: any[] = [];
        let paramIndex = 1;

        if (updates.email) {
          userUpdates.push(`email = $${paramIndex++}`);
          userValues.push(updates.email);
        }
        if (updates.name) {
          userUpdates.push(`name = $${paramIndex++}`);
          userValues.push(updates.name);
        }

        if (userUpdates.length > 0) {
          userValues.push(userId);
          await client.query(
            `UPDATE jz_users SET ${userUpdates.join(', ')} WHERE id = $${paramIndex}`,
            userValues
          );
        }
      }

      // 3. 更新jz_user_profiles表（扩展字段）
      if (updates.phone || updates.department || updates.position || updates.preferences) {
        const profileUpdates: string[] = [];

        if (updates.phone !== undefined) {
          profileUpdates.push('phone = EXCLUDED.phone');
        }
        if (updates.department !== undefined) {
          profileUpdates.push('department = EXCLUDED.department');
        }
        if (updates.position !== undefined) {
          profileUpdates.push('position = EXCLUDED.position');
        }
        if (updates.preferences !== undefined) {
          profileUpdates.push('preferences = EXCLUDED.preferences');
        }
        profileUpdates.push('updated_at = NOW()');

        // 使用 UPSERT 确保profile记录存在
        await client.query(`
          INSERT INTO jz_user_profiles (user_id, phone, department, position, preferences, is_first_fill)
          VALUES ($1, $2, $3, $4, $5, true)
          ON CONFLICT (user_id) DO UPDATE SET
            ${profileUpdates.join(', ')}
        `, [
          userId,
          updates.phone ?? null,
          updates.department ?? null,
          updates.position ?? null,
          updates.preferences ? JSON.stringify(updates.preferences) : '{}',
        ]);
      }

      this.logger.log(`User profile updated: ${userId}`);

      // 返回更新后的完整信息
      return await this.getUserProfile(userId);
    });
  }

  /**
   * 检查用户信息是否完整
   * 用于判断是否需要提示用户补充信息
   */
  async isProfileComplete(userId: string): Promise<boolean> {
    const profile = await this.getUserProfile(userId);
    if (!profile) return false;

    // 必填项检查
    const requiredFields = ['email'];
    for (const field of requiredFields) {
      if (!profile[field] || profile[field].trim() === '') {
        return false;
      }
    }

    return true;
  }

  /**
   * 获取用户信息变更历史
   */
  async getProfileChangeHistory(userId: string, limit = 20): Promise<any[]> {
    const { rows } = await this.db.query(`
      SELECT c.*, u.name as user_name
      FROM jz_user_profile_changes c
      LEFT JOIN jz_users u ON c.user_id = u.id
      WHERE c.user_id = $1
      ORDER BY c.changed_at DESC
      LIMIT $2
    `, [userId, limit]);

    return rows.map(row => ({
      id: row.id,
      fieldName: row.field_name,
      oldValue: row.old_value,
      newValue: row.new_value,
      changeReason: row.change_reason,
      changeSource: row.change_source,
      changedAt: row.changed_at,
      userName: row.user_name,
    }));
  }

  /**
   * 验证邮箱格式
   */
  validateEmailFormat(email: string): boolean {
    const emailRegex = /^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/;
    return emailRegex.test(email);
  }

  /**
   * 同步用户邮箱到主用户表（当用户更新个人信息时）
   */
  private async syncEmailToUserTable(userId: string, email: string): Promise<void> {
    await this.db.query('UPDATE jz_users SET email = $2 WHERE id = $1', [userId, email]);
  }
}
