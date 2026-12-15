/**
 * T-P-08（MC07）：待办快捷动作（办理人校验、终结、排空与降级、以办理人主体调用 inbox.actionHandler、按返回值更新）
 * 与写入参数校验。数据库用 mock；SQL 在真实库上的行为见 inbox.pg.spec.ts。
 */
import { BadGatewayException, BadRequestException, ConflictException, ForbiddenException, HttpException, NotFoundException } from '@nestjs/common';
import { InboxService } from './inbox.service';

const TASK_ID = '11111111-2222-4333-8444-555555555555';

function taskRow(over: Record<string, unknown> = {}) {
  return {
    id: TASK_ID, appId: 'io.jzai.esuite', taskRef: 'wf:t1', version: '3', assigneeId: 'u1',
    kind: 'approval', status: 'pending', priority: 'urgent', title: '审批订单 SO-1', dueAt: null, subject: null,
    summaryFields: [{ label: '金额', value: '12,000' }], deepLink: { panelId: 'u001F1', route: '/so/1' },
    quickActions: [
      { id: 'approve', label: '通过', kind: 'approve', confirm: true },
      { id: 'reject', label: '驳回', kind: 'reject', input: { label: '意见', required: true, maxLength: 20 } },
      { id: 'open', label: '打开', kind: 'open' },
    ],
    lastError: null, createdAt: '2026-11-07T00:00:00Z', updatedAt: '2026-11-07T00:00:00Z', completedAt: null,
    ...over,
  };
}

function setup(opts: { row?: Record<string, unknown>; draining?: boolean; degraded?: boolean; manifest?: any; status?: string } = {}) {
  const row = taskRow(opts.row);
  const queries: Array<{ sql: string; params: any[] }> = [];
  const db = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      queries.push({ sql, params });
      if (sql.includes('FROM jz_inbox_tasks t WHERE t.id = $1')) return { rows: params[0] === TASK_ID ? [row] : [] };
      if (sql.includes('count(*)')) return { rows: [{ openTasks: 1, urgentTasks: 1, unreadMessages: 0 }] };
      return { rows: [], rowCount: 1 };
    }),
  };
  const handler = jest.fn(async () => ({ task: { version: 4, status: 'completed' }, message: '已通过' }));
  const registry = {
    findOne: jest.fn(async () => ({
      appId: 'io.jzai.esuite', status: opts.status ?? 'active', licenseReadonlyUntil: null,
      manifest: opts.manifest ?? {
        appId: 'io.jzai.esuite',
        inbox: { actionHandler: 'Inbox.action' },
        backend: { controllers: [{ class: 'Inbox', handlers: ['Inbox.action'] }] },
      },
    })),
  };
  const loader = { getModuleRef: jest.fn(() => ({ controllers: { Inbox: { action: handler } } })) };
  const activation = { isDraining: jest.fn(() => !!opts.draining) };
  const companions = { isDegraded: jest.fn(() => (opts.degraded ? { degraded: true, reason: 'solver down' } : { degraded: false })) };
  const connectionBindings = { createClient: jest.fn(() => ({ listBindings: jest.fn() })) };
  const audit = { log: jest.fn(async () => undefined) };
  const events = { changed: jest.fn() };
  const svc = new InboxService(db as any, registry as any, loader as any, activation as any, companions as any,
    connectionBindings as any, audit as any, events as any);
  const upsert = jest.spyOn(svc, 'upsertTask').mockImplementation(async (_appId, input: any) => ({
    task: { ...input, id: TASK_ID, appId: 'io.jzai.esuite', lastError: null } as any,
    applied: true,
  }));
  const u1 = { id: 'u1', roleId: 'mgr', role: { permissions: ['chat:use'] } };
  const u2 = { id: 'u2', role: { permissions: [] } };
  return { svc, db, queries, handler, registry, loader, activation, companions, audit, events, upsert, u1, u2 };
}

describe('InboxService.runAction（MC07 / T-P-08）', () => {
  // T-P-08-C04
  it('C04: a user who is not the assignee gets 403 and the app handler is not called', async () => {
    const s = setup();
    await expect(s.svc.runAction(TASK_ID, 'approve', {}, s.u2)).rejects.toBeInstanceOf(ForbiddenException);
    expect(s.handler).not.toHaveBeenCalled();
    expect(s.registry.findOne).not.toHaveBeenCalled();
  });

  // T-P-08-C05
  it.each(['completed', 'cancelled', 'expired'])('C05: a %s task returns 409', async status => {
    const s = setup({ row: { status } });
    await expect(s.svc.runAction(TASK_ID, 'approve', {}, s.u1)).rejects.toBeInstanceOf(ConflictException);
    expect(s.handler).not.toHaveBeenCalled();
  });

  // T-P-08-C06
  it('C06: a draining app returns 409 like invoke; a degraded app returns 503', async () => {
    const draining = setup({ draining: true });
    const err = await draining.svc.runAction(TASK_ID, 'approve', {}, draining.u1).catch(e => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(409);
    expect(err.message).toBe('App io.jzai.esuite is deactivating');
    expect(draining.handler).not.toHaveBeenCalled();

    const degraded = setup({ degraded: true });
    const err2 = await degraded.svc.runAction(TASK_ID, 'approve', {}, degraded.u1).catch(e => e);
    expect(err2.getStatus()).toBe(503);
    expect(degraded.handler).not.toHaveBeenCalled();
  });

  it('an expired license returns 403 APP_LICENSE_EXPIRED like invoke', async () => {
    const s = setup({ status: 'license_expired' });
    const err = await s.svc.runAction(TASK_ID, 'approve', {}, s.u1).catch(e => e);
    expect(err).toBeInstanceOf(ForbiddenException);
    expect(err.getResponse()).toEqual(expect.objectContaining({ code: 'APP_LICENSE_EXPIRED' }));
    expect(s.handler).not.toHaveBeenCalled();
  });

  // T-P-08-C07
  it('C07: approve calls the handler once with the assignee principal and updates the task from the result', async () => {
    const s = setup();
    const res = await s.svc.runAction(TASK_ID, 'approve', { input: '' }, s.u1);
    expect(s.handler).toHaveBeenCalledTimes(1);
    const [body, invocation] = s.handler.mock.calls[0] as any[];
    expect(body).toEqual({ taskRef: 'wf:t1', actionId: 'approve', kind: 'approve', input: '', task: { version: 3, status: 'pending' } });
    expect(invocation).toEqual(expect.objectContaining({
      appId: 'io.jzai.esuite', userId: 'u1', roleIds: ['mgr'],
      license: { state: 'valid', readonlyUntil: null },
      principal: expect.objectContaining({ type: 'user', userId: 'u1', origin: 'inbox-action:io.jzai.esuite' }),
    }));
    expect(Object.isFrozen(invocation)).toBe(true);
    expect(s.upsert).toHaveBeenCalledWith('io.jzai.esuite', expect.objectContaining({
      taskRef: 'wf:t1', version: 4, status: 'completed', assigneeId: 'u1', title: '审批订单 SO-1',
      summaryFields: [{ label: '金额', value: '12,000' }],
    }));
    expect(res).toEqual(expect.objectContaining({ ok: true, message: '已通过', task: expect.objectContaining({ status: 'completed', version: 4 }) }));
    expect(s.audit.log).toHaveBeenCalledWith('io.jzai.esuite', 'inbox_action', 'u1',
      { taskId: TASK_ID, taskRef: 'wf:t1', actionId: 'approve', kind: 'approve', ok: true });
  });

  it('keeps the record when the handler returns no task, and records nothing of the user input in the audit', async () => {
    const s = setup();
    s.handler.mockResolvedValueOnce({} as any);
    const res = await s.svc.runAction(TASK_ID, 'reject', { input: '价格不对' }, s.u1);
    expect(s.upsert).not.toHaveBeenCalled();
    expect(res.task).toEqual(expect.objectContaining({ version: 3, status: 'pending' }));
    expect((s.handler.mock.calls[0] as any[])[0].input).toBe('价格不对');
    expect(JSON.stringify(s.audit.log.mock.calls)).not.toContain('价格不对');
  });

  it('records the error on the task, audits ok:false and rethrows when the handler fails', async () => {
    const s = setup();
    s.handler.mockRejectedValueOnce(new ForbiddenException('职责分离：不能审批自己提交的订单'));
    await expect(s.svc.runAction(TASK_ID, 'approve', {}, s.u1)).rejects.toBeInstanceOf(ForbiddenException);
    const update = s.queries.find(q => q.sql.includes('SET last_error = $2'));
    expect(update?.params).toEqual([TASK_ID, '职责分离：不能审批自己提交的订单']);
    expect(s.audit.log).toHaveBeenCalledWith('io.jzai.esuite', 'inbox_action', 'u1', expect.objectContaining({ ok: false }));
    expect(s.events.changed).toHaveBeenCalledWith('u1', expect.objectContaining({ taskIds: [TASK_ID] }));
  });

  it('turns a plain error with a 4xx status into an HTTP error with the app message', async () => {
    const s = setup();
    s.handler.mockRejectedValueOnce(Object.assign(new Error('状态已变化，请刷新'), { status: 409 }));
    const err = await s.svc.runAction(TASK_ID, 'approve', {}, s.u1).catch(e => e);
    expect(err).toBeInstanceOf(HttpException);
    expect(err.getStatus()).toBe(409);
    expect(err.message).toBe('状态已变化，请刷新');
  });

  it('records only a generic reason for non-4xx app errors (internals are logged, not shown)', async () => {
    const s = setup();
    const warn = jest.spyOn((s.svc as any).logger, 'warn').mockImplementation(() => undefined);
    s.handler.mockRejectedValueOnce(new Error('duplicate key value violates unique constraint "so_pkey"'));
    await expect(s.svc.runAction(TASK_ID, 'approve', {}, s.u1)).rejects.toThrow('duplicate key');
    const update = s.queries.find(q => q.sql.includes('SET last_error = $2'));
    expect(update?.params).toEqual([TASK_ID, '应用处理失败，请稍后重试，或打开应用处理']);
    expect(String(warn.mock.calls[0][0])).toContain('duplicate key');
  });

  it('clears a previous error after a successful action', async () => {
    const s = setup({ row: { lastError: '上次失败' } });
    const res = await s.svc.runAction(TASK_ID, 'approve', {}, s.u1);
    expect(s.queries.some(q => q.sql.includes('SET last_error = NULL'))).toBe(true);
    expect(res.task.lastError).toBeNull();
  });

  it('rejects an invalid handler result with 502', async () => {
    const s = setup();
    s.handler.mockResolvedValueOnce({ task: { version: 'x' } } as any);
    await expect(s.svc.runAction(TASK_ID, 'approve', {}, s.u1)).rejects.toBeInstanceOf(BadGatewayException);
    expect(s.upsert).not.toHaveBeenCalled();
  });

  it('validates the action and its input before calling the app', async () => {
    const s = setup();
    await expect(s.svc.runAction(TASK_ID, 'nope', {}, s.u1)).rejects.toBeInstanceOf(NotFoundException);
    await expect(s.svc.runAction(TASK_ID, 'open', {}, s.u1)).rejects.toBeInstanceOf(BadRequestException);
    await expect(s.svc.runAction(TASK_ID, 'reject', { input: '  ' }, s.u1)).rejects.toThrow('需要填写意见');
    await expect(s.svc.runAction(TASK_ID, 'reject', { input: 'x'.repeat(21) }, s.u1)).rejects.toThrow('超过 20 字符');
    await expect(s.svc.runAction(TASK_ID, 'reject', { input: 3 }, s.u1)).rejects.toThrow('input 必须是字符串');
    await expect(s.svc.runAction('not-a-uuid', 'approve', {}, s.u1)).rejects.toBeInstanceOf(NotFoundException);
    await expect(s.svc.runAction('22222222-2222-4333-8444-555555555555', 'approve', {}, s.u1)).rejects.toBeInstanceOf(NotFoundException);
    expect(s.handler).not.toHaveBeenCalled();
  });

  it('returns 404 when the app does not declare inbox.actionHandler or the handler is not loaded', async () => {
    const noHandler = setup({ manifest: { appId: 'io.jzai.esuite', backend: { controllers: [] } } });
    await expect(noHandler.svc.runAction(TASK_ID, 'approve', {}, noHandler.u1)).rejects.toThrow('does not declare inbox.actionHandler');
    const notLoaded = setup();
    notLoaded.loader.getModuleRef.mockReturnValue(undefined as any);
    await expect(notLoaded.svc.runAction(TASK_ID, 'approve', {}, notLoaded.u1)).rejects.toThrow('Controller Inbox.action not available');
  });

  it('does not run two actions on the same task at once', async () => {
    const s = setup();
    let release!: () => void;
    s.handler.mockImplementationOnce(() => new Promise(r => { release = () => r({}); }) as any);
    const first = s.svc.runAction(TASK_ID, 'approve', {}, s.u1);
    await new Promise(r => setTimeout(r, 10));
    await expect(s.svc.runAction(TASK_ID, 'approve', {}, s.u1)).rejects.toThrow('上一个动作仍在处理');
    release();
    await first;
    await expect(s.svc.runAction(TASK_ID, 'approve', {}, s.u1)).resolves.toEqual(expect.objectContaining({ ok: true }));
  });
});

describe('InboxService 写入参数校验（MC07 / T-P-08）', () => {
  const svc = () => new InboxService({ query: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, { changed: jest.fn() } as any);

  it('rejects malformed tasks and messages with 400 before touching the database', async () => {
    const s = svc();
    const bad: unknown[] = [
      { taskRef: 't', version: -1, assigneeId: 'u1', kind: 'approval', status: 'pending', title: 'x' },
      { taskRef: 't', version: 1, assigneeId: 'u1', kind: 'chat', status: 'pending', title: 'x' },
      { taskRef: 't', version: 1, assigneeId: 'u1', kind: 'approval', status: 'pending', title: 'x',
        quickActions: [{ id: 'a', label: 'A', kind: 'approve' }, { id: 'a', label: 'B', kind: 'reject' }] },
      { taskRef: 't', version: 1, assigneeId: 'u1', kind: 'approval', status: 'pending', title: 'x',
        deepLink: { panelId: 'p1', route: 'no-slash' } },
      // 路由上限与前端面板深链相同（512，T-P-09）
      { taskRef: 't', version: 1, assigneeId: 'u1', kind: 'approval', status: 'pending', title: 'x',
        deepLink: { panelId: 'p1', route: `/${'a'.repeat(512)}` } },
    ];
    for (const input of bad) await expect(s.upsertTask('app.a', input)).rejects.toBeInstanceOf(BadRequestException);
    await expect(s.sendMessage('app.a', { userIds: [], category: 'system', title: 'x' })).rejects.toBeInstanceOf(BadRequestException);
    await expect(s.sendMessage('app.a', { userIds: ['u1'], category: 'chat', title: 'x' })).rejects.toThrow('Invalid inbox message');
    expect((s as any).db.query).not.toHaveBeenCalled();
  });

  it('clientFor binds the appId and exposes only the two write methods', async () => {
    const s = svc();
    const send = jest.spyOn(s, 'sendMessage').mockResolvedValue({ ids: [], deduplicated: 0 });
    const upsert = jest.spyOn(s, 'upsertTask').mockResolvedValue({ task: {} as any, applied: true });
    const client = s.clientFor('app.a');
    expect(Object.keys(client).sort()).toEqual(['sendMessage', 'upsertTask']);
    expect(Object.isFrozen(client)).toBe(true);
    await client.sendMessage({ userIds: ['u1'], category: 'system', title: 'x', appId: 'app.evil' } as any);
    await client.upsertTask({ taskRef: 't' } as any);
    expect(send).toHaveBeenCalledWith('app.a', expect.anything());
    expect(upsert).toHaveBeenCalledWith('app.a', expect.anything());
  });
});
