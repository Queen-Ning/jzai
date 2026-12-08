import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  buildAppTree, groupPermissions, holdsPermission, matchesPermission, runSequential, subjectOptions,
  type InstalledAppLite, type PermissionGrantSummary,
} from './app-permissions';

const perm = (id: string, group: PermissionGrantSummary['group'], extra: Partial<PermissionGrantSummary> = {}): PermissionGrantSummary => ({
  id, label: { zh: `权限 ${id}` }, group, users: [], roles: [], departments: [], ...extra,
});

describe('应用权限页：应用列表（T-P-20）', () => {
  it('托管应用放在宿主下面，宿主未安装的单独列出并标明', () => {
    const apps: InstalledAppLite[] = [
      { appId: 'io.jzai.esuite', name: { zh: '企业套件' } },
      // 按显示名排序：名称前缀 A、B 使顺序不依赖中文排序规则
      { appId: 'jzs.order', name: { zh: 'B 订单管理' }, manifest: { tags: ['x', 'hosted-by:io.jzai.esuite'] } },
      { appId: 'jzs.crm', name: { zh: 'A 客户管理' }, manifest: { tags: ['hosted-by:io.jzai.esuite'] } },
      { appId: 'jzs.lost', name: { zh: '孤立壳包' }, manifest: { tags: ['hosted-by:io.jzai.gone'] } },
      { appId: 'com.acme.ps', name: { zh: '生产排程' } },
    ];
    const tree = buildAppTree(apps);
    assert.deepStrictEqual(tree.map(n => n.app.appId).sort(), ['com.acme.ps', 'io.jzai.esuite', 'jzs.lost']);
    const suite = tree.find(n => n.app.appId === 'io.jzai.esuite')!;
    assert.deepStrictEqual(suite.hosted.map(a => a.appId), ['jzs.crm', 'jzs.order']);
    assert.strictEqual(tree.find(n => n.app.appId === 'jzs.lost')!.orphanHostId, 'io.jzai.gone');
  });
});

describe('应用权限页：分组与搜索（T-P-20）', () => {
  const perms = [
    perm('u1:fn.so', 'function', { label: { zh: '销售订单', en: 'Sales order' } }),
    perm('u1:op.so.create', 'operation', { description: { zh: '新建销售订单' } }),
    perm('u1:scope.so.dept', 'scope'),
    perm('u1:doc.requirements', 'other'),
    perm('u1:field.so.price.read', 'field'),
  ];

  it('按功能、操作、数据范围、字段、其他的顺序分组', () => {
    assert.deepStrictEqual(groupPermissions(perms).map(g => g.group), ['function', 'operation', 'scope', 'field', 'other']);
  });

  it('已从清单删除的项单独一组排在最后', () => {
    const withStale = [perm('u1:old', 'other', { undeclared: true }), ...perms];
    const groups = groupPermissions(withStale);
    assert.deepStrictEqual(groups.map(g => g.group), ['function', 'operation', 'scope', 'field', 'other', 'undeclared']);
    assert.deepStrictEqual(groups.at(-1)!.items.map(p => p.id), ['u1:old']);
    assert.deepStrictEqual(groups.find(g => g.group === 'other')!.items.map(p => p.id), ['u1:doc.requirements']);
  });

  it('搜索匹配编号、名称与说明（不区分大小写），没有匹配项的分组不显示', () => {
    assert.deepStrictEqual(groupPermissions(perms, '销售订单').map(g => g.items.map(p => p.id)), [['u1:fn.so'], ['u1:op.so.create']]);
    assert.deepStrictEqual(groupPermissions(perms, 'SALES').map(g => g.group), ['function']);
    assert.deepStrictEqual(groupPermissions(perms, 'scope.so').map(g => g.group), ['scope']);
    assert.strictEqual(matchesPermission(perms[0], '  '), true);
  });

  // T-P-20-C09（纯函数部分）：400 项分组与搜索
  it('400 项时分组与搜索仍正确', () => {
    const many = Array.from({ length: 400 }, (_, i) => perm(`u1:op.x${i}`, i % 2 ? 'operation' : 'scope'));
    const groups = groupPermissions(many);
    assert.deepStrictEqual(groups.map(g => [g.group, g.items.length]), [['operation', 200], ['scope', 200]]);
    assert.deepStrictEqual(groupPermissions(many, 'x399').flatMap(g => g.items.map(p => p.id)), ['u1:op.x399']);
  });
});

describe('应用权限页：授权对象与批量授予（T-P-20）', () => {
  it('判断某对象是否已持有，并生成对象选项', () => {
    const p = perm('u1:fn.so', 'function', { roles: [{ id: 'r1', name: '销售经理', level: 'user' }] });
    assert.strictEqual(holdsPermission(p, 'role', 'r1'), true);
    assert.strictEqual(holdsPermission(p, 'user', 'r1'), false);
    const subjects = { users: [{ id: 'u1', name: '张三', username: 'zhangsan' }, { id: 'u2', name: '', username: 'lisi' }], roles: [], departments: [{ id: 'D1', name: '销售部' }] };
    assert.deepStrictEqual(subjectOptions(subjects, 'user'), [{ id: 'u1', label: '张三（zhangsan）' }, { id: 'u2', label: 'lisi' }]);
    assert.deepStrictEqual(subjectOptions(subjects, 'department'), [{ id: 'D1', label: '销售部' }]);
    assert.deepStrictEqual(subjectOptions(null, 'role'), []);
  });

  // T-P-20-C03（纯函数部分）：第 3 次写入失败时成功 4 条、失败 1 条，失败项可重试
  it('逐项执行，一项失败不影响其他项，返回失败原因', async () => {
    const calls: string[] = [];
    let attempt = 0;
    const write = async (id: string) => {
      calls.push(id);
      attempt += 1;
      if (attempt === 3) throw new Error('网络错误');
    };
    const ids = ['p1', 'p2', 'p3', 'p4', 'p5'];
    const first = await runSequential(ids, write);
    assert.deepStrictEqual(first.succeeded, ['p1', 'p2', 'p4', 'p5']);
    assert.deepStrictEqual(first.failed, [{ item: 'p3', error: '网络错误' }]);
    const retry = await runSequential(first.failed.map(f => f.item), write);
    assert.deepStrictEqual(retry, { succeeded: ['p3'], failed: [] });
    assert.deepStrictEqual(calls, ['p1', 'p2', 'p3', 'p4', 'p5', 'p3']);
  });
});
