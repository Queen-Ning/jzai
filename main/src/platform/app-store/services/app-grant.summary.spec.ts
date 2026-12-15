/**
 * T-P-20（MC12）：listGrantsByTarget —— 按权限项汇总已授权的用户、角色、部门，按分组排序。
 */
import { NotFoundException } from '@nestjs/common';
import { AppGrantService } from './app-grant.service';

const NAMES: Record<string, Record<string, string | null>> = {
  user: { u1: '张三', u2: null },
  role: { r1: '销售经理' },
  department: { D1: '销售部' },
};

function setup(permissions: unknown[] | undefined, grantRows: Array<Record<string, string>>) {
  const calls: Array<{ sql: string; params: any[] }> = [];
  const db = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('FROM jz_app_grants g') && sql.includes('LEFT JOIN jz_users u')) {
        return {
          rows: grantRows
            .filter(g => g.app_id === params[0] && g.level !== 'none')
            .map(g => ({
              permissionId: g.permission_id,
              targetType: g.target_type,
              targetId: g.target_id,
              level: g.level,
              targetName: NAMES[g.target_type]?.[g.target_id] ?? null,
            })),
        };
      }
      throw new Error(`unexpected sql: ${sql}`);
    }),
  };
  const registry = {
    findOne: jest.fn(async (appId: string) => (appId === 'A' ? { appId: 'A', manifest: { permissions } } : null)),
  };
  return { service: new AppGrantService(db as any, registry as any), calls };
}

const grant = (permission_id: string, target_type: string, target_id: string, level = 'user') =>
  ({ app_id: 'A', permission_id, target_type, target_id, level });

describe('AppGrantService.listGrantsByTarget（MC12 / T-P-20）', () => {
  // T-P-20-C02
  it('C02: p1 → u1 and r1; p2 → D1; p3 → nothing', async () => {
    const s = setup([
      { id: 'a:p1', label: { zh: '功能一' }, group: 'function' },
      { id: 'a:p2', label: { zh: '功能二' }, group: 'function' },
      { id: 'a:p3', label: { zh: '功能三' }, group: 'function' },
    ], [grant('a:p1', 'user', 'u1'), grant('a:p1', 'role', 'r1'), grant('a:p2', 'department', 'D1')]);
    const rows = await s.service.listGrantsByTarget('A');
    expect(rows.map(r => r.id)).toEqual(['a:p1', 'a:p2', 'a:p3']);
    expect(rows[0]).toEqual(expect.objectContaining({
      users: [{ id: 'u1', name: '张三', level: 'user' }],
      roles: [{ id: 'r1', name: '销售经理', level: 'user' }],
      departments: [],
    }));
    expect(rows[1]).toEqual(expect.objectContaining({ users: [], roles: [], departments: [{ id: 'D1', name: '销售部', level: 'user' }] }));
    expect(rows[2]).toEqual(expect.objectContaining({ users: [], roles: [], departments: [] }));
    // 一次查询取全部授权，只取有效授权；对象名称联表取得，不展开成员
    expect(s.calls).toHaveLength(1);
    expect(s.calls[0].sql).toContain("g.level <> 'none'");
    expect(s.calls[0].params).toEqual(['A']);
  });

  it('orders by group (function, operation, scope, field, other) and keeps manifest order within a group', async () => {
    const s = setup([
      { id: 'a:x', label: { zh: '其他' } },
      { id: 'a:f2', label: { zh: '字段' }, group: 'field' },
      { id: 'a:op1', label: { zh: '操作一' }, group: 'operation' },
      { id: 'a:sc', label: { zh: '范围' }, group: 'scope' },
      { id: 'a:fn', label: { zh: '功能' }, group: 'function' },
      { id: 'a:op2', label: { zh: '操作二' }, group: 'operation' },
      { id: 'a:bad', label: { zh: '旧值' }, group: 'role' },
    ], []);
    const rows = await s.service.listGrantsByTarget('A');
    expect(rows.map(r => [r.id, r.group])).toEqual([
      ['a:fn', 'function'], ['a:op1', 'operation'], ['a:op2', 'operation'], ['a:sc', 'scope'],
      ['a:f2', 'field'], ['a:x', 'other'], ['a:bad', 'other'],
    ]);
  });

  it('passes label, description and default through; keeps admin level; deleted targets have no name', async () => {
    const s = setup([
      { id: 'a:use', label: { zh: '进入', en: 'Use' }, description: { zh: '调用任何接口的前提' }, default: 'user' },
    ], [grant('a:use', 'user', 'u2', 'admin'), grant('a:use', 'role', 'gone')]);
    const [row] = await s.service.listGrantsByTarget('A');
    expect(row).toEqual({
      id: 'a:use', label: { zh: '进入', en: 'Use' }, description: { zh: '调用任何接口的前提' },
      group: 'other', default: 'user',
      users: [{ id: 'u2', name: null, level: 'admin' }],
      roles: [{ id: 'gone', name: null, level: 'user' }],
      departments: [],
    });
  });

  // 旧授权仍赋予应用级访问（未声明权限的面板、handler 与工具只要求持有该应用任一授权），须列出供撤销
  it('lists grants of permissions removed from the manifest last, flagged undeclared', async () => {
    const s = setup([{ id: 'a:p1', label: { zh: '功能一' }, group: 'function' }],
      [grant('a:zold', 'user', 'u1'), grant('a:old', 'role', 'r1'), grant('a:old', 'user', 'u1')]);
    const rows = await s.service.listGrantsByTarget('A');
    expect(rows.map(r => [r.id, r.undeclared ?? false])).toEqual([['a:p1', false], ['a:old', true], ['a:zold', true]]);
    expect(rows[1]).toEqual({
      id: 'a:old', label: { zh: 'a:old' }, group: 'other', undeclared: true,
      users: [{ id: 'u1', name: '张三', level: 'user' }], roles: [{ id: 'r1', name: '销售经理', level: 'user' }], departments: [],
    });
  });

  it('returns [] for an app without permissions or grants, and 404 for an unknown app', async () => {
    const none = setup(undefined, []);
    await expect(none.service.listGrantsByTarget('A')).resolves.toEqual([]);
    await expect(none.service.listGrantsByTarget('B')).rejects.toBeInstanceOf(NotFoundException);
  });

  it('setGrant may revoke (level none) a permission no longer declared, but not grant it', async () => {
    const s = setup([{ id: 'a:p1', label: { zh: '功能一' } }], []);
    const writes: string[] = [];
    (s.service as any).db.query = jest.fn(async (sql: string) => { writes.push(sql.trim().split(/\s+/).slice(0, 3).join(' ')); return { rows: [] }; });
    await expect(s.service.setGrant({ appId: 'A', permissionId: 'a:old', targetType: 'user', targetId: 'u1', level: 'user' }))
      .rejects.toThrow('not declared');
    expect(writes).toEqual([]);
    await s.service.setGrant({ appId: 'A', permissionId: 'a:old', targetType: 'user', targetId: 'u1', level: 'none' });
    expect(writes).toEqual(['DELETE FROM jz_app_grants', 'DELETE FROM jz_resource_grants']);
  });
});
