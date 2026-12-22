import { describe, it } from 'node:test';
import assert from 'node:assert';
import { groupPermissions, type InstalledAppLite } from './app-permissions';
import {
  copyRoleName, diffSets, grantedDeclaredCount, grantsByApp, isBuiltinRole, manifestPermissionItems,
  normalizePlatformDraft, platformGroups, setsEqual,
} from './role-permissions';

const app = (permissions: unknown[]): InstalledAppLite => ({ appId: 'A', name: { zh: '应用' }, manifest: { permissions } });

describe('角色与权限页：平台权限（T-P-27）', () => {
  it('按模块分组，保持字典顺序，设置分签组标记 needsSettings', () => {
    const groups = platformGroups([
      { id: 'cw:view', module: 'cw', action: 'view', label: '查看' },
      { id: 'nav:apps', module: 'nav', action: 'apps', label: '应用' },
      { id: 'cfg:users', module: 'cfg', action: 'users', label: '用户' },
      { id: 'cw:manage', module: 'cw', action: 'manage', label: '管理' },
    ]);
    assert.deepStrictEqual(groups.map(g => [g.module, g.label, g.items.length, g.needsSettings]), [
      ['cw', 'AI员工', 2, false], ['nav', '导航菜单', 1, false], ['cfg', '设置面板分签', 1, true],
    ]);
  });

  it('保存前：没有 nav:settings 时剥离 cfg:*，去掉 sys:admin，保留其他项', () => {
    assert.deepStrictEqual(normalizePlatformDraft(['cfg:users', 'nav:apps', 'kb:read', 'sys:admin']), ['kb:read', 'nav:apps']);
    assert.deepStrictEqual(normalizePlatformDraft(['cfg:users', 'nav:settings', 'nav:settings']), ['cfg:users', 'nav:settings']);
  });

  it('内置角色：isSystem 或 id 为 admin、user', () => {
    assert.strictEqual(isBuiltinRole({ id: 'admin', isSystem: false }), true);
    assert.strictEqual(isBuiltinRole({ id: 'x', isSystem: true }), true);
    assert.strictEqual(isBuiltinRole({ id: 'x', isSystem: false }), false);
  });
});

describe('角色与权限页：应用权限（T-P-27）', () => {
  it('按应用汇总角色授权', () => {
    const m = grantsByApp([
      { appId: 'A', permissionId: 'a:1', level: 'user' },
      { appId: 'A', permissionId: 'a:2', level: 'user' },
      { appId: 'B', permissionId: 'b:1', level: 'admin' },
    ]);
    assert.deepStrictEqual([...m.get('A')!], ['a:1', 'a:2']);
    assert.deepStrictEqual([...m.get('B')!], ['b:1']);
  });

  it('清单：声明项按顺序、去重、未知分组归入 other；已删除但仍持有的项排在最后', () => {
    const items = manifestPermissionItems(app([
      { id: 'a:1', label: { zh: '一' }, group: 'function' },
      { id: 'a:2', label: { zh: '二' }, group: 'weird', default: 'user' },
      { id: 'a:1', label: { zh: '重复' } },
      { label: { zh: '没有编号' } },
    ]), new Set(['a:1', 'a:gone']));
    assert.deepStrictEqual(items.map(i => [i.id, i.group, !!i.undeclared]), [
      ['a:1', 'function', false], ['a:2', 'other', false], ['a:gone', 'other', true],
    ]);
    assert.strictEqual(items[1].default, 'user');
    // 与应用权限页共用分组函数
    assert.deepStrictEqual(groupPermissions(items).map(g => g.group), ['function', 'other', 'undeclared']);
  });

  it('已授予数只计声明项', () => {
    const a = app([{ id: 'a:1' }, { id: 'a:2' }]);
    assert.strictEqual(grantedDeclaredCount(a, new Set(['a:1', 'a:gone'])), 1);
    assert.strictEqual(grantedDeclaredCount(a, undefined), 0);
  });

  it('差异与相等', () => {
    assert.deepStrictEqual(diffSets(new Set(['a', 'b']), new Set(['b', 'c'])), { added: ['c'], removed: ['a'] });
    assert.strictEqual(setsEqual(new Set(['a', 'b']), new Set(['b', 'a'])), true);
    assert.strictEqual(setsEqual(new Set(['a']), new Set(['a', 'b'])), false);
  });
});

describe('角色与权限页：复制（T-P-27）', () => {
  it('默认名称「X 副本」，重名加序号', () => {
    assert.strictEqual(copyRoleName('销售', []), '销售 副本');
    assert.strictEqual(copyRoleName('销售', ['销售 副本', '销售 副本 2']), '销售 副本 3');
  });
});
