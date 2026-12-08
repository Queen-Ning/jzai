import { describe, it } from 'node:test';
import assert from 'node:assert';
import {
  EMPTY_COUNTS, GENERIC_ACTION_ERROR, actionErrorText, appLabel, applyTaskUpdate, badgeCount, badgeText, bellTitle,
  callableActions, formatDue, formatTime, inputProblem, markMessagesRead, mergeCounts, needsConfirm, openActionLabel,
  openTargetOf, parseCounts, sortDoneTasks, sortMessages, sortOpenTasks,
  type InboxMessage, type InboxTask,
} from './inbox';

const task = (over: Partial<InboxTask>): InboxTask => ({
  id: 't1', appId: 'app.a', appName: { zh: '订单', en: 'Orders' }, taskRef: 'wf:1', version: 1, assigneeId: 'u1',
  kind: 'approval', status: 'pending', priority: 'normal', title: '审批', dueAt: null, subject: null,
  summaryFields: [], deepLink: null, quickActions: [], lastError: null,
  createdAt: '2026-11-07T00:00:00.000Z', updatedAt: '2026-11-07T00:00:00.000Z', completedAt: null,
  ...over,
});

const message = (over: Partial<InboxMessage>): InboxMessage => ({
  id: 'm1', appId: 'app.a', appName: null, category: 'system', priority: 'normal', title: '通知', summary: null,
  subject: null, deepLink: null, expiresAt: null, readAt: null, createdAt: '2026-11-07T00:00:00.000Z',
  ...over,
});

describe('未读计数合并（T-P-09）', () => {
  it('推送中的计数直接取用；载荷无效时保持原值', () => {
    const cur = { openTasks: 1, urgentTasks: 0, unreadMessages: 2 };
    assert.deepStrictEqual(mergeCounts(cur, { counts: { openTasks: 2, urgentTasks: 1, unreadMessages: 2 }, taskIds: ['t'] }),
      { openTasks: 2, urgentTasks: 1, unreadMessages: 2 });
    for (const bad of [null, undefined, {}, { counts: null }, { counts: { openTasks: -1, urgentTasks: 0, unreadMessages: 0 } },
      { counts: { openTasks: 1.5, urgentTasks: 0, unreadMessages: 0 } }, { counts: { openTasks: '1', urgentTasks: 0, unreadMessages: 0 } },
      { counts: { openTasks: 1, urgentTasks: 0 } }]) {
      assert.strictEqual(mergeCounts(cur, bad), cur);
    }
  });

  it('计数没有变化时返回原对象', () => {
    const cur = { openTasks: 1, urgentTasks: 0, unreadMessages: 2 };
    assert.strictEqual(mergeCounts(cur, { counts: { ...cur } }), cur);
  });

  it('parseCounts 只取三个计数，多余字段忽略', () => {
    assert.deepStrictEqual(parseCounts({ openTasks: 0, urgentTasks: 0, unreadMessages: 3, extra: 1 }),
      { openTasks: 0, urgentTasks: 0, unreadMessages: 3 });
    assert.strictEqual(parseCounts('x'), null);
  });

  it('铃铛数字为待办加未读消息，超过 99 显示 99+', () => {
    assert.strictEqual(badgeCount(EMPTY_COUNTS), 0);
    assert.strictEqual(badgeCount({ openTasks: 3, urgentTasks: 1, unreadMessages: 4 }), 7);
    assert.strictEqual(badgeText(99), '99');
    assert.strictEqual(badgeText(100), '99+');
    assert.strictEqual(bellTitle({ openTasks: 3, urgentTasks: 1, unreadMessages: 4 }), '消息与待办：待办 3（紧急 1），未读消息 4');
    assert.strictEqual(bellTitle(EMPTY_COUNTS), '消息与待办：待办 0，未读消息 0');
  });
});

describe('排序（T-P-09）', () => {
  it('待办：紧急在前，到期早的在前，没有到期时间的在后，再按最近更新', () => {
    const list = [
      task({ id: 'low', priority: 'low', dueAt: '2026-11-08T00:00:00Z' }),
      task({ id: 'n-nodue-old', updatedAt: '2026-11-07T01:00:00Z' }),
      task({ id: 'n-nodue-new', updatedAt: '2026-11-07T02:00:00Z' }),
      task({ id: 'n-due-late', dueAt: '2026-11-10T00:00:00Z' }),
      task({ id: 'n-due-early', dueAt: '2026-11-09T00:00:00Z' }),
      task({ id: 'urgent', priority: 'urgent' }),
    ];
    assert.deepStrictEqual(sortOpenTasks(list).map(t => t.id),
      ['urgent', 'n-due-early', 'n-due-late', 'n-nodue-new', 'n-nodue-old', 'low']);
    assert.strictEqual(list[0].id, 'low', '不修改原数组');
  });

  it('已办按结束时间倒序（没有结束时间时用更新时间），消息按创建时间倒序', () => {
    const done = [
      task({ id: 'a', completedAt: '2026-11-07T01:00:00Z' }),
      task({ id: 'b', completedAt: null, updatedAt: '2026-11-07T03:00:00Z' }),
      task({ id: 'c', completedAt: '2026-11-07T02:00:00Z' }),
    ];
    assert.deepStrictEqual(sortDoneTasks(done).map(t => t.id), ['b', 'c', 'a']);
    const msgs = [message({ id: 'old', createdAt: '2026-11-06T00:00:00Z' }), message({ id: 'new', createdAt: '2026-11-07T00:00:00Z' })];
    assert.deepStrictEqual(sortMessages(msgs).map(m => m.id), ['new', 'old']);
  });

  it('动作成功后：结束或改派的待办移出，仍未结束的替换并重新排序，沿用原 appName', () => {
    // 动作接口返回的记录不带 appName
    const returned = (over: Partial<InboxTask>) => {
      const t: Partial<InboxTask> = task(over);
      delete t.appName;
      return t as Omit<InboxTask, 'appName'>;
    };
    const list = sortOpenTasks([task({ id: 'a' }), task({ id: 'b', dueAt: '2026-11-09T00:00:00Z' })]);
    assert.deepStrictEqual(applyTaskUpdate(list, returned({ id: 'a', status: 'completed', version: 2 })).map(t => t.id), ['b']);
    assert.deepStrictEqual(applyTaskUpdate(list, returned({ id: 'a', assigneeId: 'u2', version: 2 })).map(t => t.id), ['b']);
    const urgent = returned({ id: 'a', priority: 'urgent', status: 'in_progress', version: 2 });
    const next = applyTaskUpdate(list, urgent);
    assert.deepStrictEqual(next.map(t => [t.id, t.status]), [['a', 'in_progress'], ['b', 'pending']]);
    assert.deepStrictEqual(next[0].appName, { zh: '订单', en: 'Orders' });
    assert.deepStrictEqual(applyTaskUpdate(list, { ...urgent, id: 'zz' }).map(t => t.id), list.map(t => t.id), '列表中没有的不加入');
  });

  it('标为已读：只改未读的；ids 为 null 时全部', () => {
    const list = [message({ id: 'a' }), message({ id: 'b' }), message({ id: 'c', readAt: '2026-11-01T00:00:00Z' })];
    const one = markMessagesRead(list, ['a'], 'NOW');
    assert.deepStrictEqual(one.map(m => m.readAt), ['NOW', null, '2026-11-01T00:00:00Z']);
    assert.deepStrictEqual(markMessagesRead(list, null, 'NOW').map(m => m.readAt), ['NOW', 'NOW', '2026-11-01T00:00:00Z']);
  });
});

describe('待办卡片（T-P-09）', () => {
  it('深链：面板 id 与路由合规时可打开；路由不合规时只打开面板', () => {
    assert.deepStrictEqual(openTargetOf({ panelId: 'u001F1', route: '/so/1' }), { panelId: 'u001F1', route: '/so/1' });
    assert.deepStrictEqual(openTargetOf({ panelId: 'u001F1' }), { panelId: 'u001F1', route: null });
    assert.deepStrictEqual(openTargetOf({ panelId: 'p', route: 'no-slash' }), { panelId: 'p', route: null });
    assert.deepStrictEqual(openTargetOf({ panelId: 'p', route: `/${'a'.repeat(512)}` }), { panelId: 'p', route: null });
    assert.strictEqual(openTargetOf({ panelId: 'bad id' }), null);
    assert.strictEqual(openTargetOf(null), null);
  });

  it('open 类动作不回调应用，只决定「打开」按钮的文字；没有深链时不显示「打开」', () => {
    const t = task({
      deepLink: { panelId: 'p1', route: '/x' },
      quickActions: [{ id: 'approve', label: '通过', kind: 'approve' }, { id: 'view', label: '查看详情', kind: 'open' }],
    });
    assert.deepStrictEqual(callableActions(t).map(a => a.id), ['approve']);
    assert.strictEqual(openActionLabel(t), '查看详情');
    assert.strictEqual(openActionLabel({ ...t, quickActions: [] }), '打开');
    assert.strictEqual(openActionLabel({ ...t, deepLink: null }), null);
  });

  it('确认：按声明；未声明时通过、驳回、退回默认确认', () => {
    assert.strictEqual(needsConfirm({ kind: 'approve' }), true);
    assert.strictEqual(needsConfirm({ kind: 'reject' }), true);
    assert.strictEqual(needsConfirm({ kind: 'return' }), true);
    assert.strictEqual(needsConfirm({ kind: 'approve', confirm: false }), false);
    assert.strictEqual(needsConfirm({ kind: 'ack' }), false);
    assert.strictEqual(needsConfirm({ kind: 'submit', confirm: true }), true);
    assert.strictEqual(needsConfirm({ kind: 'open', confirm: true }), false);
  });

  it('输入校验：必填与长度', () => {
    const a = { label: '驳回', input: { label: '意见', required: true, maxLength: 5 } };
    assert.strictEqual(inputProblem(a, '  '), '「驳回」需要填写意见');
    assert.strictEqual(inputProblem(a, '123456'), '不能超过 5 个字');
    assert.strictEqual(inputProblem(a, '不同意'), null);
    assert.strictEqual(inputProblem({ label: '通过' }, ''), null);
  });

  it('失败原因：4xx 与 502 用服务端消息，其他 5xx 用通用说明，网络错误单独说明', () => {
    assert.strictEqual(actionErrorText(403, { message: '只有办理人可以处理该待办' }), '只有办理人可以处理该待办');
    assert.strictEqual(actionErrorText(400, { message: ['a', 'b'] }), 'a；b');
    assert.strictEqual(actionErrorText(409, null), '请求失败（409）');
    assert.strictEqual(actionErrorText(502, { message: '应用返回的结果无效：task.status: Invalid' }), '应用返回的结果无效：task.status: Invalid');
    assert.strictEqual(actionErrorText(500, { message: 'Internal server error' }), GENERIC_ACTION_ERROR);
    assert.strictEqual(actionErrorText(503, { message: 'degraded' }), GENERIC_ACTION_ERROR);
    assert.strictEqual(actionErrorText(0, null), '网络错误，请稍后重试');
  });

  it('应用名按界面语言取值并回退', () => {
    assert.strictEqual(appLabel({ zh: '订单', en: 'Orders' }, 'app.a', 'en'), 'Orders');
    assert.strictEqual(appLabel({ zh: '订单', en: 'Orders' }, 'app.a', 'zh-TW'), '订单');
    assert.strictEqual(appLabel({ zh: '订单' }, 'app.a', 'en'), '订单');
    assert.strictEqual(appLabel(null, 'app.a', 'zh-CN'), 'app.a');
  });

  it('到期与时间的显示', () => {
    const now = new Date(2026, 10, 7, 10, 0, 0);
    assert.deepStrictEqual(formatDue(new Date(2026, 10, 7, 9, 0).toISOString(), now), { text: '已逾期', overdue: true });
    assert.deepStrictEqual(formatDue(new Date(2026, 10, 7, 18, 5).toISOString(), now), { text: '今天 18:05 到期', overdue: false });
    assert.deepStrictEqual(formatDue(new Date(2026, 10, 8, 9, 0).toISOString(), now), { text: '明天 09:00 到期', overdue: false });
    assert.deepStrictEqual(formatDue(new Date(2026, 10, 20, 9, 0).toISOString(), now), { text: '11月20日到期', overdue: false });
    assert.deepStrictEqual(formatDue(new Date(2027, 0, 3, 9, 0).toISOString(), now), { text: '2027年1月3日到期', overdue: false });
    assert.strictEqual(formatDue(null, now), null);
    assert.strictEqual(formatDue('not a date', now), null);

    assert.strictEqual(formatTime(new Date(2026, 10, 7, 9, 59, 30).toISOString(), now), '刚刚');
    assert.strictEqual(formatTime(new Date(2026, 10, 7, 9, 35).toISOString(), now), '25 分钟前');
    assert.strictEqual(formatTime(new Date(2026, 10, 7, 8, 5).toISOString(), now), '今天 08:05');
    assert.strictEqual(formatTime(new Date(2026, 10, 6, 23, 0).toISOString(), now), '昨天 23:00');
    assert.strictEqual(formatTime(new Date(2026, 9, 1, 8, 0).toISOString(), now), '10月1日');
    assert.strictEqual(formatTime(new Date(2025, 9, 1, 8, 0).toISOString(), now), '2025年10月1日');
    assert.strictEqual(formatTime(null, now), '');
  });
});
