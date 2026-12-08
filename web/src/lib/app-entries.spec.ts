import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  appDisplayName, appEntryDescription, appEntryPanelTitle, appReadonlyHint, isReadonlyEntry, type AppEntry,
} from './app-entries';

const base: AppEntry = {
  appId: 'io.jzai.esuite',
  name: { zh: '企业套件', en: 'Enterprise Suite' },
  version: '1.0.0',
  description: { zh: '业务系统构建', en: 'Build business systems' },
  license: { state: 'valid', readonlyUntil: null },
  entryPanels: [{ id: 'esMain', name: { zh: '工作台', en: 'Workbench' } }],
};

describe('应用入口显示（T-P-19）', () => {
  it('标题、名称与说明按语言取值，缺失时回退', () => {
    assert.strictEqual(appEntryPanelTitle(base.entryPanels[0], 'en-US'), 'Workbench');
    assert.strictEqual(appEntryPanelTitle(base.entryPanels[0], 'zh-CN'), '工作台');
    assert.strictEqual(appEntryPanelTitle({ id: 'x' }, 'zh-CN'), 'x');
    assert.strictEqual(appDisplayName(null, 'app.x'), 'app.x');
    assert.strictEqual(appEntryDescription(base, 'en'), 'Build business systems');
    assert.strictEqual(appEntryDescription({ ...base, description: null }, 'zh'), undefined);
  });

  it('授权有效时没有只读标记', () => {
    assert.strictEqual(isReadonlyEntry(base), false);
    assert.strictEqual(appReadonlyHint(base), null);
    assert.strictEqual(appReadonlyHint({ ...base, license: undefined }), null);
  });

  // T-P-19-C05（前端显示）
  it('只读期内显示截止日；来自宿主时写明是宿主的授权', () => {
    const until = '2026-12-07T12:00:00.000Z';
    const local = new Date(until);
    const day = `${local.getFullYear()}-${String(local.getMonth() + 1).padStart(2, '0')}-${String(local.getDate()).padStart(2, '0')}`;
    const self: AppEntry = { ...base, license: { state: 'readonly', readonlyUntil: until }, readonlyCause: 'self' };
    assert.strictEqual(isReadonlyEntry(self), true);
    assert.strictEqual(appReadonlyHint(self), `授权已到期，只读至 ${day}，续订后恢复`);
    const hosted: AppEntry = { ...self, appId: 'jzs.order', readonlyCause: 'host', hostAppId: 'io.jzai.esuite' };
    assert.strictEqual(appReadonlyHint(hosted), `宿主应用的授权已到期，只读至 ${day}，续订后恢复`);
    assert.strictEqual(appReadonlyHint({ ...self, license: { state: 'readonly', readonlyUntil: null } }), '授权已到期，当前为只读，续订后恢复');
  });
});
