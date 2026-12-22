/**
 * T-P-02（MC02）：首方门面 appstore:host。
 *
 * 单元部分用桩验证门控、托管标签、卸载、审计与参数传递。
 * 权限计算与持有人展开依赖 SQL，只在设置 APP_HOST_TEST_DATABASE_URL 时连真实 PostgreSQL 运行：
 * 每次在随机 schema 中建最小表结构（jz_users、jz_roles、jz_department_members、jz_app_grants），结束后删除。
 */
import { Pool } from 'pg';
import { listPlatformMethods } from '../runtime/process/protocol';
import { AppAuditService } from './app-audit.service';
import { AppGrantService } from './app-grant.service';
import { AppPlatformService, PERMISSION_HOLDERS_LIMIT, USER_MANAGERS_LIMIT } from './app-platform.service';
import { AppUninstallService } from './app-uninstall.service';

const SUITE = 'io.jzai.esuite';
const HOSTED = [`hosted-by:${SUITE}`];

function app(appId: string, extra: Record<string, unknown> = {}, tags?: string[]) {
  return {
    appId, version: '1.0.0', status: 'active',
    manifest: { appId, tags, permissions: [], ...extra },
  };
}

function makePlatform(opts: { apps: any[]; db?: any; grants?: any }) {
  const audit = { log: jest.fn(async () => undefined) };
  const uninstaller = { uninstall: jest.fn(async () => undefined) };
  const registry = {
    findAll: jest.fn(async () => opts.apps),
    findOne: jest.fn(async (id: string) => opts.apps.find(a => a.appId === id) ?? null),
  };
  const db = opts.db ?? { query: jest.fn(async () => ({ rows: [] })) };
  const grants = opts.grants ?? new AppGrantService(db, registry as any);
  const moduleRef = {
    get: jest.fn((token: unknown) => {
      if (token === AppAuditService) return audit;
      if (token === AppUninstallService) return uninstaller;
      if (token === AppGrantService) return grants;
      throw new Error(`unexpected token ${String(token)}`);
    }),
  };
  const platform = new AppPlatformService(
    moduleRef as any, registry as any, {} as any, {} as any, db,
    {} as any, {} as any, {} as any, {} as any, {} as any,
  );
  const facade = platform.buildFacade({ appId: SUITE, platformCapabilities: ['appstore:manage', 'appstore:host'] } as any)!;
  return { platform, facade, audit, uninstaller, registry, db, grants };
}

describe('T-P-02 appstore:host 门控', () => {
  it('C01：首方只声明 appstore:manage → 门面无 host', () => {
    const { platform } = makePlatform({ apps: [] });
    const facade = platform.buildFacade({ appId: 'io.jzai.x', platformCapabilities: ['appstore:manage'] } as any);
    expect(facade).toBeDefined();
    expect(facade!.host).toBeUndefined();
  });

  it('C02：第三方 appId 声明 appstore:host → undefined', () => {
    const { platform } = makePlatform({ apps: [] });
    expect(platform.buildFacade({ appId: 'com.acme.suite', platformCapabilities: ['appstore:host'] } as any)).toBeUndefined();
  });

  it('只声明 appstore:host 也能取得门面；十三个方法可被独立进程运行时代理（两层路径；MC19 加了开放接口凭据的四个）', () => {
    const { platform } = makePlatform({ apps: [] });
    const facade = platform.buildFacade({ appId: SUITE, platformCapabilities: ['appstore:host'] } as any);
    expect(Object.keys(facade!)).toEqual(['host']);
    expect(listPlatformMethods(facade).sort()).toEqual([
      'host.createOpenCredential', 'host.getAppPermissions', 'host.getUserProfile', 'host.listHostedApps',
      'host.listOpenCredentials',
      'host.listOrgUsers', 'host.listPermissionHolders', 'host.listUserManagerChains', 'host.listUserManagers',
      'host.revokeOpenCredential', 'host.rotateOpenCredential',
      'host.searchOrg', 'host.uninstallApp',
    ]);
  });
});

describe('T-P-02 托管应用', () => {
  it('C03：带托管标签的应用 → 调用卸载一次并写审计', async () => {
    const { facade, uninstaller, audit } = makePlatform({ apps: [app('A', {}, HOSTED)] });
    await facade.host!.uninstallApp('A', { purgeData: false });
    expect(uninstaller.uninstall).toHaveBeenCalledTimes(1);
    expect(uninstaller.uninstall).toHaveBeenCalledWith('A', { purgeData: false });
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_uninstall_app', null, { appId: 'A', purgeData: false });
  });

  it('purgeData: true 原样传给卸载', async () => {
    const { facade, uninstaller } = makePlatform({ apps: [app('A', {}, HOSTED)] });
    await facade.host!.uninstallApp('A', { purgeData: true });
    expect(uninstaller.uninstall).toHaveBeenCalledWith('A', { purgeData: true });
  });

  it('C04：无托管标签 → 抛错且不调用卸载；托管给其他应用同样拒绝', async () => {
    const { facade, uninstaller, audit } = makePlatform({
      apps: [app('B'), app('C', {}, ['hosted-by:io.jzai.other'])],
    });
    await expect(facade.host!.uninstallApp('B')).rejects.toThrow(`App B is not hosted by ${SUITE}`);
    await expect(facade.host!.uninstallApp('C')).rejects.toThrow(`App C is not hosted by ${SUITE}`);
    await expect(facade.host!.uninstallApp('missing')).rejects.toThrow('App missing not found');
    expect(uninstaller.uninstall).not.toHaveBeenCalled();
    expect(audit.log).not.toHaveBeenCalled();
  });

  it('C08：两个应用带托管标签、一个不带 → 只返回两个', async () => {
    const { facade, audit } = makePlatform({
      apps: [app('A', {}, HOSTED), app('B'), { ...app('C', {}, [...HOSTED, 'x']), status: 'uninstalled' }],
    });
    const hosted = await facade.host!.listHostedApps();
    expect(hosted).toEqual([
      { appId: 'A', version: '1.0.0', status: 'active', tags: HOSTED },
      { appId: 'C', version: '1.0.0', status: 'uninstalled', tags: [...HOSTED, 'x'] },
    ]);
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_list_hosted_apps', null, { count: 2 });
  });
});

describe('T-P-02 用户与权限（桩）', () => {
  function userDb(users: Record<string, any>, depts: Record<string, string[]> = {}) {
    return {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('FROM jz_users u LEFT JOIN jz_roles')) {
          const u = users[params[0]];
          return { rows: u ? [{ id: params[0], ...u }] : [] };
        }
        if (sql.includes('FROM jz_department_members WHERE user_id')) {
          return { rows: (depts[params[0]] ?? []).map(d => ({ department_id: d })) };
        }
        return { rows: [] };
      }),
    };
  }

  it('C07：用户属于两个部门 → departmentIds 含两个部门，permissions 为角色权限', async () => {
    const db = userDb({ u1: { name: '张三', role_id: 'r1', status: 'active', permissions: ['chat:use', 'kb:read'] } }, { u1: ['D1', 'D2'] });
    const { facade, audit } = makePlatform({ apps: [], db });
    await expect(facade.host!.getUserProfile('u1')).resolves.toEqual({
      id: 'u1', name: '张三', roleId: 'r1', departmentIds: ['D1', 'D2'], permissions: ['chat:use', 'kb:read'],
    });
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_get_user_profile', null, { userId: 'u1', found: true });
  });

  it('用户不存在或已停用 → getUserProfile 返回 null，getAppPermissions 返回 []', async () => {
    const db = userDb({ u3: { name: '停用', role_id: 'admin', status: 'disabled', permissions: ['sys:admin'] } });
    const { facade } = makePlatform({ apps: [app('A', { permissions: [{ id: 'p1', default: 'user' }] }, HOSTED)], db });
    await expect(facade.host!.getUserProfile('u9')).resolves.toBeNull();
    await expect(facade.host!.getUserProfile('u3')).resolves.toBeNull();
    await expect(facade.host!.getAppPermissions('A', 'u3')).resolves.toEqual([]);
  });

  it('C05、C06（桩）：非管理员逐项判定并以用户主体调用；管理员直接返回全部声明权限', async () => {
    const db = userDb({
      u1: { name: '甲', role_id: 'r1', status: 'active', permissions: ['chat:use'] },
      ua: { name: '管理员', role_id: 'admin', status: 'active', permissions: ['sys:admin'] },
    }, { u1: ['D1'] });
    const grants = { hasPermissionForPrincipal: jest.fn(async (_a: string, p: string) => p !== 'p3') };
    const A = app('A', { permissions: [{ id: 'p1' }, { id: 'p2' }, { id: 'p3', default: 'none' }] }, HOSTED);
    const { facade, audit } = makePlatform({ apps: [A], db, grants });

    await expect(facade.host!.getAppPermissions('A', 'u1')).resolves.toEqual(['p1', 'p2']);
    expect(grants.hasPermissionForPrincipal).toHaveBeenCalledTimes(3);
    expect(grants.hasPermissionForPrincipal).toHaveBeenCalledWith('A', 'p1', expect.objectContaining({
      type: 'user', userId: 'u1', roleIds: ['r1'], departmentIds: ['D1'],
    }));
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_get_app_permissions', null, { appId: 'A', userId: 'u1', found: true, count: 2 });

    grants.hasPermissionForPrincipal.mockClear();
    await expect(facade.host!.getAppPermissions('A', 'ua')).resolves.toEqual(['p1', 'p2', 'p3']);
    expect(grants.hasPermissionForPrincipal).not.toHaveBeenCalled();
  });

  it('权限查询的目标只能是调用方自身或其托管的应用', async () => {
    const db = userDb({ ua: { name: 'admin', role_id: 'admin', status: 'active', permissions: ['sys:admin'] } });
    const { facade } = makePlatform({
      apps: [
        app(SUITE, { permissions: [{ id: 'es:build' }] }),
        app('B', { permissions: [{ id: 'p1' }] }),
      ],
      db,
    });
    await expect(facade.host!.getAppPermissions(SUITE, 'ua')).resolves.toEqual(['es:build']);
    await expect(facade.host!.getAppPermissions('B', 'ua')).rejects.toThrow(`App B is not hosted by ${SUITE}`);
    await expect(facade.host!.listPermissionHolders('B', 'p1')).rejects.toThrow(`App B is not hosted by ${SUITE}`);
  });

  it('listPermissionHolders：未声明的权限拒绝；departmentIds 原样作为参数；超过 500 人时截断', async () => {
    const rows = Array.from({ length: PERMISSION_HOLDERS_LIMIT + 1 }, (_, i) => ({ id: `u${String(i).padStart(4, '0')}` }));
    const db = { query: jest.fn(async () => ({ rows })) };
    const { facade, audit } = makePlatform({ apps: [app('A', { permissions: [{ id: 'p1' }] }, HOSTED)], db });
    await expect(facade.host!.listPermissionHolders('A', 'nope')).rejects.toThrow('Permission nope not declared by A');

    const all = await facade.host!.listPermissionHolders('A', 'p1');
    expect(all.truncated).toBe(true);
    expect(all.userIds).toHaveLength(PERMISSION_HOLDERS_LIMIT);
    expect((db.query.mock.calls[0] as any[])[1]).toEqual(['A', 'p1', null]);

    await facade.host!.listPermissionHolders('A', 'p1', { departmentIds: ['D2'] });
    expect((db.query.mock.calls[1] as any[])[1]).toEqual(['A', 'p1', ['D2']]);
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_list_permission_holders', null, expect.objectContaining({
      appId: 'A', permissionId: 'p1', count: PERMISSION_HOLDERS_LIMIT, truncated: true,
    }));
  });
});

const DB_URL = process.env.APP_HOST_TEST_DATABASE_URL;
const describeDb = DB_URL ? describe : describe.skip;

describeDb('T-P-02 权限计算与持有人展开（PostgreSQL）', () => {
  const schema = `tp02_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  const db = { query: (sql: string, params?: unknown[]) => pool.query(sql, params as any[]) };

  const PERM_APP = app('io.jzai.shell-perm', {
    permissions: [{ id: 'p1', default: 'none' }, { id: 'p2', default: 'none' }, { id: 'p3', default: 'none' }],
  }, HOSTED);
  const HOLD_APP = app('io.jzai.shell-hold', {
    permissions: [{ id: 'p1', default: 'none' }, { id: 'p2', default: 'user' }, { id: 'pm', default: 'none' }],
  }, HOSTED);

  beforeAll(async () => {
    admin = new Pool({ connectionString: DB_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: DB_URL, max: 2, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE jz_roles (id text PRIMARY KEY, permissions text[] NOT NULL DEFAULT '{}');
      CREATE TABLE jz_users (id text PRIMARY KEY, name text NOT NULL, role_id text NOT NULL DEFAULT 'user', status text NOT NULL DEFAULT 'active');
      CREATE TABLE jz_department_members (user_id text NOT NULL, department_id text NOT NULL, PRIMARY KEY (user_id, department_id));
      CREATE TABLE jz_app_grants (app_id text, permission_id text, target_type text, target_id text, level text,
        UNIQUE (app_id, permission_id, target_type, target_id));
      INSERT INTO jz_roles VALUES ('user', '{chat:use}'), ('admin', '{sys:admin}'), ('r1', '{chat:use}'), ('rp', '{chat:use}'), ('rmany', '{}');
      -- C05、C06：up 直授 p1，所在角色 rp 授 p2；p3 无授权且 default 为 none；ua 为管理员
      INSERT INTO jz_users VALUES ('up', '权限用户', 'rp', 'active'), ('ua', '管理员', 'admin', 'active');
      INSERT INTO jz_app_grants VALUES
        ('io.jzai.shell-perm', 'p1', 'user', 'up', 'user'),
        ('io.jzai.shell-perm', 'p2', 'role', 'rp', 'user');
      -- C10 至 C12：p1 直授 u1、授角色 r1（u2、u3）、授部门 D1（u3、u4）；u4 停用；管理员 u9 无显式授权；u2 属于 D2
      INSERT INTO jz_users VALUES ('u1', '甲', 'user', 'active'), ('u2', '乙', 'r1', 'active'), ('u3', '丙', 'r1', 'active'),
        ('u4', '丁', 'user', 'disabled'), ('u9', '管理员', 'admin', 'active');
      INSERT INTO jz_department_members VALUES ('u3', 'D1'), ('u4', 'D1'), ('u2', 'D2');
      INSERT INTO jz_app_grants VALUES
        ('io.jzai.shell-hold', 'p1', 'user', 'u1', 'user'),
        ('io.jzai.shell-hold', 'p1', 'role', 'r1', 'user'),
        ('io.jzai.shell-hold', 'p1', 'department', 'D1', 'user'),
        ('io.jzai.shell-hold', 'p1', 'user', 'u9', 'none');
      -- 截断：角色 rmany 的 501 名成员持有 pm
      INSERT INTO jz_users SELECT 'm' || lpad(g::text, 4, '0'), 'm', 'rmany', 'active' FROM generate_series(1, 501) g;
      INSERT INTO jz_app_grants VALUES ('io.jzai.shell-hold', 'pm', 'role', 'rmany', 'user');
    `);
  }, 30000);

  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  const realPlatform = () => makePlatform({ apps: [PERM_APP, HOLD_APP], db });

  it('C05：直授 p1、角色授 p2、p3 默认 none → [p1, p2]', async () => {
    await expect(realPlatform().facade.host!.getAppPermissions('io.jzai.shell-perm', 'up')).resolves.toEqual(['p1', 'p2']);
  });

  it('default 为 user 的权限在无授权时计入（getAppPermissions 看 default）', async () => {
    await expect(realPlatform().facade.host!.getAppPermissions('io.jzai.shell-hold', 'u1')).resolves.toEqual(['p1', 'p2']);
  });

  it('C06：管理员 → p1、p2、p3', async () => {
    await expect(realPlatform().facade.host!.getAppPermissions('io.jzai.shell-perm', 'ua')).resolves.toEqual(['p1', 'p2', 'p3']);
  });

  it('C07（真实表）：部门与角色权限', async () => {
    await expect(realPlatform().facade.host!.getUserProfile('u3')).resolves.toEqual({
      id: 'u3', name: '丙', roleId: 'r1', departmentIds: ['D1'], permissions: ['chat:use'],
    });
  });

  it('C10：直授、角色、部门展开后去重；不含停用的 u4 与无显式授权的管理员 u9', async () => {
    await expect(realPlatform().facade.host!.listPermissionHolders('io.jzai.shell-hold', 'p1'))
      .resolves.toEqual({ userIds: ['u1', 'u2', 'u3'], truncated: false });
  });

  it('C11：按部门 D2 过滤 → 只返回 u2；空部门列表 → 无人', async () => {
    const host = realPlatform().facade.host!;
    await expect(host.listPermissionHolders('io.jzai.shell-hold', 'p1', { departmentIds: ['D2'] }))
      .resolves.toEqual({ userIds: ['u2'], truncated: false });
    await expect(host.listPermissionHolders('io.jzai.shell-hold', 'p1', { departmentIds: [] }))
      .resolves.toEqual({ userIds: [], truncated: false });
  });

  it('C12：p2 的 default 为 user 但无授权记录 → 空数组', async () => {
    await expect(realPlatform().facade.host!.listPermissionHolders('io.jzai.shell-hold', 'p2'))
      .resolves.toEqual({ userIds: [], truncated: false });
  });

  it('超过 500 人 → 截断为前 500 个并标记 truncated', async () => {
    const result = await realPlatform().facade.host!.listPermissionHolders('io.jzai.shell-hold', 'pm');
    expect(result.truncated).toBe(true);
    expect(result.userIds).toHaveLength(500);
    expect(result.userIds[0]).toBe('m0001');
    expect(result.userIds[499]).toBe('m0500');
  });
});

describe('44 T-S3-09 listUserManagers（流程审批的升级）', () => {
  it('参数检查与上限；同一用户只取最先的一类上级（资料、部门负责人、上级部门负责人），去重；写审计', async () => {
    const rows = [
      { user_id: 'u1', manager: 'm1', rank: 1 },
      { user_id: 'u1', manager: 'h1', rank: 2 },
      { user_id: 'u2', manager: 'h1', rank: 2 },
      { user_id: 'u2', manager: 'h2', rank: 2 },
      { user_id: 'u2', manager: 'p1', rank: 3 },
      { user_id: 'u3', manager: 'p1', rank: 3 },
    ];
    const db = { query: jest.fn(async () => ({ rows })) };
    const { facade, audit } = makePlatform({ apps: [], db });
    await expect(facade.host!.listUserManagers('u1' as any)).rejects.toThrow('userIds must be an array of strings');
    await expect(facade.host!.listUserManagers(Array.from({ length: USER_MANAGERS_LIMIT + 1 }, (_, i) => `x${i}`))).rejects.toThrow(`At most ${USER_MANAGERS_LIMIT} users`);
    await expect(facade.host!.listUserManagers([])).resolves.toEqual({});
    expect(db.query).not.toHaveBeenCalled();
    await expect(facade.host!.listUserManagers(['u1', 'u2', 'u3', 'u4', 'u1'])).resolves.toEqual({ u1: ['m1'], u2: ['h1', 'h2'], u3: ['p1'], u4: [] });
    expect((db.query.mock.calls[0] as any[])[1]).toEqual([['u1', 'u2', 'u3', 'u4']]);
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_list_user_managers', null, { count: 4, found: 3 });
  });
});

describeDb('44 T-S3-09 listUserManagers（PostgreSQL）', () => {
  const schema = `ts309_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  const db = { query: (sql: string, params?: unknown[]) => pool.query(sql, params as any[]) };
  beforeAll(async () => {
    admin = new Pool({ connectionString: DB_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: DB_URL, max: 2, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE jz_users (id text PRIMARY KEY, name text NOT NULL, role_id text NOT NULL DEFAULT 'user', status text NOT NULL DEFAULT 'active');
      CREATE TABLE jz_departments (id text PRIMARY KEY, parent_id text, head_user_id text);
      CREATE TABLE jz_department_members (user_id text NOT NULL, department_id text NOT NULL, role text NOT NULL DEFAULT 'member', PRIMARY KEY (user_id, department_id));
      CREATE TABLE jz_user_profiles (user_id text PRIMARY KEY, manager_id text);
      -- 部门 D0（负责人 boss）下有 D1（head_user_id 为 h1）与 D2（成员角色 head 的 h2）；停用的 h3 也是 D2 的负责人
      INSERT INTO jz_users VALUES ('boss', '总经理', 'user', 'active'), ('h1', '一部负责人', 'user', 'active'), ('h2', '二部负责人', 'user', 'active'),
        ('h3', '停用的负责人', 'user', 'disabled'), ('a', '甲', 'user', 'active'), ('b', '乙', 'user', 'active'), ('c', '丙', 'user', 'active'), ('m', '直属上级', 'user', 'active');
      INSERT INTO jz_departments VALUES ('D0', NULL, 'boss'), ('D1', 'D0', 'h1'), ('D2', 'D0', NULL);
      INSERT INTO jz_department_members VALUES ('h1', 'D1', 'member'), ('a', 'D1', 'member'), ('h2', 'D2', 'head'), ('h3', 'D2', 'head'), ('b', 'D2', 'member'), ('c', 'D1', 'member');
      -- c 的资料中写了直属上级 m
      INSERT INTO jz_user_profiles VALUES ('a', NULL), ('c', 'm');
    `);
  }, 30000);
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });
  it('资料中的上级优先；否则部门负责人（两种登记方式，不含停用的）；负责人本人取上级部门的负责人；顶层负责人没有上级', async () => {
    const { facade } = makePlatform({ apps: [], db });
    await expect(facade.host!.listUserManagers(['a', 'b', 'c', 'h1', 'h2', 'boss', 'nobody'])).resolves.toEqual({
      a: ['h1'], b: ['h2'], c: ['m'], h1: ['boss'], h2: ['boss'], boss: [], nobody: [],
    });
  });
});

describe('48 T-W-02 组织查询（参数检查与审计，桩）', () => {
  it('listOrgUsers：至少一类条件；项数、层级与类型检查；条件原样作为参数；审计不含姓名', async () => {
    const db = { query: jest.fn(async () => ({ rows: [{ id: 'u1' }, { id: 'u2' }] })) };
    const { facade, audit } = makePlatform({ apps: [], db });
    await expect(facade.host!.listOrgUsers({})).rejects.toThrow('At least one of userIds, roleIds, positions or departments is required');
    await expect(facade.host!.listOrgUsers({ roleIds: 'r1' as any })).rejects.toThrow('roleIds must be an array');
    await expect(facade.host!.listOrgUsers({ roleIds: Array.from({ length: 101 }, (_, i) => `r${i}`) })).rejects.toThrow('At most 100 roleIds');
    await expect(facade.host!.listOrgUsers({ departments: [{ id: 'D1', up: 11 }] })).rejects.toThrow('departments[0].up must be an integer between 0 and 10');
    await expect(facade.host!.listOrgUsers({ departments: [{ id: '' }] })).rejects.toThrow('departments[0].id must be a non-empty string');
    expect(db.query).not.toHaveBeenCalled();
    await expect(facade.host!.listOrgUsers({ roleIds: ['r1', 'r1'], positions: [' 销售总监 '], departments: [{ id: 'D1', includeSub: true, heads: true, up: 1 }], within: { departmentIds: ['D0'], includeSub: true } }))
      .resolves.toEqual({ userIds: ['u1', 'u2'], truncated: false });
    expect((db.query.mock.calls[0] as any[])[1]).toEqual([[], ['r1'], ['销售总监'], JSON.stringify([{ id: 'D1', include_sub: true, heads: true, up: 1 }]), ['D0'], true, true, null]);
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_list_org_users', null, {
      userIds: 0, roleIds: ['r1'], positions: 1, departments: ['D1'], within: ['D0'], among: null, count: 2, truncated: false,
    });
  });

  it('listUserManagerChains 与 searchOrg：参数检查', async () => {
    const db = { query: jest.fn(async () => ({ rows: [] })) };
    const { facade } = makePlatform({ apps: [], db });
    await expect(facade.host!.listUserManagerChains(['a'], 0)).rejects.toThrow('depth must be an integer between 1 and 10');
    await expect(facade.host!.listUserManagerChains(['a'], 11)).rejects.toThrow('depth must be an integer between 1 and 10');
    await expect(facade.host!.listUserManagerChains(Array.from({ length: 101 }, (_, i) => `x${i}`), 2)).rejects.toThrow('At most 100 users');
    await expect(facade.host!.searchOrg({ kind: 'team' as any })).rejects.toThrow('kind must be one of');
    await expect(facade.host!.searchOrg({ kind: 'user', limit: 101 })).rejects.toThrow('limit must be an integer between 1 and 100');
    await expect(facade.host!.searchOrg({ kind: 'user', offset: -1 })).rejects.toThrow('offset must be an integer');
    await expect(facade.host!.searchOrg({ kind: 'user', keyword: 'x'.repeat(51) })).rejects.toThrow('keyword must be at most 50 characters');
    expect(db.query).not.toHaveBeenCalled();
  });
});

describeDb('48 T-W-02 组织查询（PostgreSQL）', () => {
  const schema = `tw02_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  let admin: Pool;
  let pool: Pool;
  const db = { query: (sql: string, params?: unknown[]) => pool.query(sql, params as any[]) };
  beforeAll(async () => {
    admin = new Pool({ connectionString: DB_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    pool = new Pool({ connectionString: DB_URL, max: 2, options: `-c search_path=${schema}` });
    await pool.query(`
      CREATE TABLE jz_roles (id text PRIMARY KEY, name text NOT NULL, description text DEFAULT '', permissions text[] NOT NULL DEFAULT '{}');
      CREATE TABLE jz_users (id text PRIMARY KEY, name text NOT NULL, username text, role_id text NOT NULL DEFAULT 'user', status text NOT NULL DEFAULT 'active', is_oem_shadow boolean NOT NULL DEFAULT false);
      CREATE TABLE jz_departments (id text PRIMARY KEY, parent_id text, name text NOT NULL, head_user_id text, sort_order int DEFAULT 0);
      CREATE TABLE jz_department_members (user_id text NOT NULL, department_id text NOT NULL, role text NOT NULL DEFAULT 'member', PRIMARY KEY (user_id, department_id));
      CREATE TABLE jz_user_profiles (user_id text PRIMARY KEY, position varchar(100), manager_id text);
      INSERT INTO jz_roles VALUES ('user', '普通用户', '', '{}'), ('sales', '销售', '销售人员', '{}'), ('fin', '财务', '', '{}'), ('r_100%', '特殊_角色', '', '{}');
      -- 公司 D0（负责人 boss）→ 销售部 D1（head_user_id 为 h1）→ 华东组 D11（成员角色 head 的 h11）；财务部 D2（没有负责人）
      INSERT INTO jz_departments VALUES ('D0', NULL, '公司', 'boss', 0), ('D1', 'D0', '销售部', 'h1', 1), ('D11', 'D1', '华东组', NULL, 1), ('D2', 'D0', '财务部', NULL, 2);
      INSERT INTO jz_users (id, name, username, role_id, status, is_oem_shadow) VALUES
        ('boss', '王总', 'wang', 'user', 'active', false), ('h1', '销售总监李', 'li', 'sales', 'active', false),
        ('h11', '华东组长赵', 'zhao', 'sales', 'active', false), ('s1', '销售甲', 'sa', 'sales', 'active', false),
        ('s2', '销售乙', 'sb', 'sales', 'disabled', false), ('f1', '会计丙', 'fc', 'fin', 'active', false),
        ('oem', '影子', 'oem', 'sales', 'active', true), ('m', '直属上级', 'mm', 'user', 'active', false);
      INSERT INTO jz_department_members VALUES ('boss', 'D0', 'member'), ('h1', 'D1', 'member'), ('h11', 'D11', 'head'), ('s1', 'D11', 'member'),
        ('s2', 'D11', 'member'), ('f1', 'D2', 'member'), ('oem', 'D11', 'member');
      INSERT INTO jz_user_profiles VALUES ('h1', '销售总监', NULL), ('h11', ' 组长 ', NULL), ('s1', '销售代表', NULL), ('s2', '销售代表', NULL),
        ('f1', '会计', 'm'), ('oem', '销售代表', NULL), ('boss', '', NULL);
    `);
  }, 30000);
  afterAll(async () => {
    await pool?.end();
    await admin?.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin?.end();
  });

  it('T-W-02-C01 按角色、岗位、部门（成员、负责人、含下级、向上 N 级）与指定用户取并集，within 过滤；排除停用与 OEM 影子', async () => {
    const { facade } = makePlatform({ apps: [], db });
    const users = async (q: any) => (await facade.host!.listOrgUsers(q)).userIds;
    expect(await users({ roleIds: ['sales'] })).toEqual(['h1', 'h11', 's1']);
    expect(await users({ positions: ['销售代表', '组长'] })).toEqual(['h11', 's1']);
    expect(await users({ departments: [{ id: 'D1' }] })).toEqual(['h1']);
    expect(await users({ departments: [{ id: 'D1', includeSub: true }] })).toEqual(['h1', 'h11', 's1']);
    expect(await users({ departments: [{ id: 'D1', heads: true, includeSub: true }] })).toEqual(['h1', 'h11']);
    // 华东组向上 1 级（销售部）与 2 级（公司）的负责人；向上超过树高时没有人
    expect(await users({ departments: [{ id: 'D11', heads: true, up: 1 }] })).toEqual(['h1']);
    expect(await users({ departments: [{ id: 'D11', heads: true, up: 2 }] })).toEqual(['boss']);
    expect(await users({ departments: [{ id: 'D11', heads: true, up: 3 }] })).toEqual([]);
    expect(await users({ departments: [{ id: 'D2', heads: true }] })).toEqual([]);
    expect(await users({ userIds: ['f1', 's2', 'nobody'], roleIds: ['fin'] })).toEqual(['f1']);
    // within：销售角色中在华东组（含下级）的人；在公司含下级的人（部门负责人只登记在 head_user_id 的也算）
    expect(await users({ roleIds: ['sales'], within: { departmentIds: ['D11'] } })).toEqual(['h11', 's1']);
    expect(await users({ roleIds: ['sales'], within: { departmentIds: ['D1'] } })).toEqual(['h1']);
    expect(await users({ roleIds: ['sales', 'user'], within: { departmentIds: ['D0'], includeSub: true } })).toEqual(['boss', 'h1', 'h11', 's1']);
    expect(await users({ roleIds: ['sales'], within: { departmentIds: [] } })).toEqual([]);
    // among（48 T-W-03 判断可发起人）：只保留这些用户
    expect(await users({ roleIds: ['sales'], among: ['s1', 'f1', 's2'] })).toEqual(['s1']);
    expect(await users({ departments: [{ id: 'D0', includeSub: true }], among: ['f1'] })).toEqual(['f1']);
    expect(await users({ roleIds: ['sales'], among: [] })).toEqual([]);
  });

  it('T-W-02-C03 第 N 级上级：资料中的上级、部门负责人、负责人取上级部门负责人；到顶停止', async () => {
    const { facade, audit } = makePlatform({ apps: [], db });
    await expect(facade.host!.listUserManagerChains(['s1', 'f1', 'boss', 'nobody'], 4)).resolves.toEqual({
      s1: [['h11'], ['h1'], ['boss']],
      f1: [['m']],
      boss: [],
      nobody: [],
    });
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_list_user_manager_chains', null, { count: 4, depth: 4, found: 2 });
    await expect(facade.host!.listUserManagerChains(['s1'], 1)).resolves.toEqual({ s1: [['h11']] });
    // listUserManagers 与第一级一致
    await expect(facade.host!.listUserManagers(['s1', 'h11', 'h1'])).resolves.toEqual({ s1: ['h11'], h11: ['h1'], h1: ['boss'] });
  });

  it('T-W-02-C03 按关键字查用户、角色、部门、岗位（分页与总数，关键字中的通配符按字面）；按编号取名称', async () => {
    const { facade, audit } = makePlatform({ apps: [], db });
    // 用户：排除停用与 OEM 影子；按姓名或用户名
    const sales = await facade.host!.searchOrg({ kind: 'user', keyword: '销售' });
    // 按姓名排序（次序随数据库的排序规则，这里只比较集合）
    expect([sales.total, sales.items.map(i => i.id).sort()]).toEqual([2, ['h1', 's1']]);
    expect(sales.items.find(i => i.id === 's1')).toEqual({ id: 's1', name: '销售甲', position: '销售代表', departmentIds: ['D11'], active: true });
    expect((await facade.host!.searchOrg({ kind: 'user', keyword: 'zhao' })).items.map(i => i.id)).toEqual(['h11']);
    const page = await facade.host!.searchOrg({ kind: 'user', limit: 2, offset: 2 });
    expect([page.total, page.items.length]).toEqual([6, 2]);
    // 按编号取：停用的也返回（active false），OEM 影子不返回
    expect((await facade.host!.searchOrg({ kind: 'user', ids: ['s2', 'oem', 'h1'] })).items.map(i => [i.id, i.active]).sort()).toEqual([['h1', true], ['s2', false]]);
    // 角色：% 与 _ 按字面
    expect((await facade.host!.searchOrg({ kind: 'role', keyword: '_' })).items.map(i => i.id)).toEqual(['r_100%']);
    expect((await facade.host!.searchOrg({ kind: 'role', keyword: '%' })).items.map(i => i.id)).toEqual(['r_100%']);
    expect((await facade.host!.searchOrg({ kind: 'role', ids: ['sales'] })).items).toEqual([{ id: 'sales', name: '销售', description: '销售人员' }]);
    // 部门：按排序号
    expect((await facade.host!.searchOrg({ kind: 'department', keyword: '部' })).items).toEqual([
      { id: 'D1', name: '销售部', parentId: 'D0' },
      { id: 'D2', name: '财务部', parentId: 'D0' },
    ]);
    // 岗位：在用的人去掉首尾空白后分组计数（停用与影子不计，空的不列）
    expect((await facade.host!.searchOrg({ kind: 'position' })).items.sort((a, b) => (a.id < b.id ? -1 : 1))).toEqual([
      { id: '会计', name: '会计', userCount: 1 },
      { id: '组长', name: '组长', userCount: 1 },
      { id: '销售代表', name: '销售代表', userCount: 1 },
      { id: '销售总监', name: '销售总监', userCount: 1 },
    ].sort((a, b) => (a.id < b.id ? -1 : 1)));
    expect(audit.log).toHaveBeenCalledWith(SUITE, 'host_search_org', null, { kind: 'position', keyword: null, ids: null, count: 4, total: 4 });
  });
});
