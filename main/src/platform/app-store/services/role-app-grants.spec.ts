/**
 * T-P-27：按角色授权（设置「角色与权限」→ 应用权限）与角色复制。
 */
import { BadRequestException, NotFoundException } from '@nestjs/common';
import { AppGrantService } from './app-grant.service';
import { copyRoleAppGrants } from './role-app-grants';
import { assertGrantablePermissions } from '../../../user/user.service';

type Call = { sql: string; params: any[] };

function setup(opts: { roles?: string[]; current?: string[]; permissions?: string[] } = {}) {
  const roles = new Set(opts.roles ?? ['r1', 'r2']);
  const calls: Call[] = [];
  const txCalls: Call[] = [];
  const db = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('FROM jz_roles')) return { rows: roles.has(params[0]) ? [{ '?column?': 1 }] : [] };
      if (sql.includes('SELECT permission_id FROM jz_app_grants')) {
        return { rows: (opts.current ?? []).map(permission_id => ({ permission_id })) };
      }
      if (sql.includes('SELECT app_id AS "appId"')) return { rows: [{ appId: 'A', permissionId: 'a:p1', level: 'user' }] };
      return { rows: [], rowCount: 0 };
    }),
    transaction: jest.fn(async (fn: (client: any) => Promise<unknown>) => fn({
      query: jest.fn(async (sql: string, params: any[] = []) => {
        txCalls.push({ sql, params });
        return { rows: [], rowCount: sql.startsWith('INSERT INTO jz_app_grants') ? 3 : 0 };
      }),
    })),
  };
  const registry = {
    findOne: jest.fn(async (appId: string) => (appId === 'A'
      ? { appId: 'A', manifest: { permissions: (opts.permissions ?? ['a:p1', 'a:p2', 'a:p3']).map(id => ({ id, label: { zh: id } })) } }
      : null)),
  };
  return { service: new AppGrantService(db as any, registry as any), db, calls, txCalls };
}

describe('AppGrantService 按角色授权（T-P-27）', () => {
  it('listRoleGrants：只查该角色的授权；角色不存在时 404', async () => {
    const s = setup();
    await expect(s.service.listRoleGrants('r1')).resolves.toEqual([{ appId: 'A', permissionId: 'a:p1', level: 'user' }]);
    const q = s.calls.find(c => c.sql.includes('SELECT app_id AS "appId"'))!;
    expect(q.sql).toContain("target_type = 'role'");
    expect(q.params).toEqual(['r1']);
    await expect(s.service.listRoleGrants('nope')).rejects.toThrow(NotFoundException);
  });

  it('setRoleAppPermissions：增补缺少的、撤销多余的，在一个事务内写入', async () => {
    const s = setup({ current: ['a:p1', 'a:p2'] });
    const res = await s.service.setRoleAppPermissions('A', 'r1', ['a:p2', 'a:p3', 'a:p3']);
    expect(res).toEqual({ added: ['a:p3'], removed: ['a:p1'] });
    expect(s.db.transaction).toHaveBeenCalledTimes(1);
    const del = s.txCalls.find(c => c.sql.includes('DELETE FROM jz_app_grants'))!;
    expect(del.params).toEqual(['A', 'r1', ['a:p1']]);
    const ins = s.txCalls.filter(c => c.sql.includes('INSERT INTO jz_app_grants'));
    expect(ins.map(c => c.params)).toEqual([['A', 'a:p3', 'r1']]);
    // 双写 jz_resource_grants：撤销一条、新增一条
    expect(s.calls.filter(c => c.sql.includes('jz_resource_grants')).length).toBe(2);
  });

  it('setRoleAppPermissions：没有变化时不开事务', async () => {
    const s = setup({ current: ['a:p1'] });
    await expect(s.service.setRoleAppPermissions('A', 'r1', ['a:p1'])).resolves.toEqual({ added: [], removed: [] });
    expect(s.db.transaction).not.toHaveBeenCalled();
  });

  it('setRoleAppPermissions：新增未声明的权限项整体拒绝，不写任何一条；撤销未声明项允许', async () => {
    const s = setup({ current: ['a:gone'] });
    await expect(s.service.setRoleAppPermissions('A', 'r1', ['a:p1', 'a:nope'])).rejects.toThrow(BadRequestException);
    expect(s.db.transaction).not.toHaveBeenCalled();
    await expect(s.service.setRoleAppPermissions('A', 'r1', [])).resolves.toEqual({ added: [], removed: ['a:gone'] });
  });

  it('setRoleAppPermissions：应用或角色不存在时 404', async () => {
    const s = setup();
    await expect(s.service.setRoleAppPermissions('X', 'r1', [])).rejects.toThrow(NotFoundException);
    await expect(s.service.setRoleAppPermissions('A', 'nope', [])).rejects.toThrow(NotFoundException);
  });

  it('copyRoleGrants：来源与目标相同时拒绝；任一角色不存在时 404', async () => {
    const s = setup();
    await expect(s.service.copyRoleGrants('r1', 'r1', 'merge')).rejects.toThrow(BadRequestException);
    await expect(s.service.copyRoleGrants('nope', 'r1', 'merge')).rejects.toThrow(NotFoundException);
    await expect(s.service.copyRoleGrants('r1', 'nope', 'merge')).rejects.toThrow(NotFoundException);
    await expect(s.service.copyRoleGrants('r1', 'r2', 'merge')).resolves.toEqual({ copied: 3 });
  });
});

describe('copyRoleAppGrants（T-P-27）', () => {
  const client = (failMirror = false) => {
    const calls: Call[] = [];
    return {
      calls,
      query: jest.fn(async (sql: string, params: any[] = []) => {
        calls.push({ sql, params });
        if (failMirror && sql.includes('DELETE FROM jz_resource_grants')) throw new Error('relation does not exist');
        return { rows: [], rowCount: sql.startsWith('INSERT INTO jz_app_grants') ? 2 : 0 };
      }),
    };
  };

  it('merge：不清空目标，按来源插入且冲突保留目标已有项，再同步双写', async () => {
    const c = client();
    await expect(copyRoleAppGrants(c, 'src', 'dst', 'merge')).resolves.toBe(2);
    expect(c.calls.some(x => x.sql.includes('DELETE FROM jz_app_grants'))).toBe(false);
    const ins = c.calls.find(x => x.sql.includes('INSERT INTO jz_app_grants'))!;
    expect(ins.sql).toContain('DO NOTHING');
    expect(ins.params).toEqual(['src', 'dst']);
    expect(c.calls.some(x => x.sql.includes('INSERT INTO jz_resource_grants'))).toBe(true);
  });

  it('replace：先清空目标角色的全部应用授权', async () => {
    const c = client();
    await copyRoleAppGrants(c, 'src', 'dst', 'replace');
    expect(c.calls[0].sql).toContain('DELETE FROM jz_app_grants');
    expect(c.calls[0].params).toEqual(['dst']);
  });

  it('双写失败只回滚到保存点，不抛错', async () => {
    const c = client(true);
    await expect(copyRoleAppGrants(c, 'src', 'dst', 'merge')).resolves.toBe(2);
    expect(c.calls.some(x => x.sql === 'ROLLBACK TO SAVEPOINT role_grant_mirror')).toBe(true);
  });

  it('AUTHZ_DUAL_WRITE=0 时不写 jz_resource_grants', async () => {
    const prev = process.env.AUTHZ_DUAL_WRITE;
    process.env.AUTHZ_DUAL_WRITE = '0';
    try {
      const c = client();
      await copyRoleAppGrants(c, 'src', 'dst', 'merge');
      expect(c.calls.some(x => x.sql.includes('jz_resource_grants'))).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.AUTHZ_DUAL_WRITE;
      else process.env.AUTHZ_DUAL_WRITE = prev;
    }
  });
});

describe('assertGrantablePermissions（T-P-27）', () => {
  it('拒绝 sys:admin 与未知权限项，接受字典内其他项', () => {
    expect(() => assertGrantablePermissions(['nav:apps', 'kb:read', 'chat:use'])).not.toThrow();
    expect(() => assertGrantablePermissions(['sys:admin'])).toThrow(/sys:admin/);
    expect(() => assertGrantablePermissions(['x:y'])).toThrow(/未知权限项/);
  });
});
