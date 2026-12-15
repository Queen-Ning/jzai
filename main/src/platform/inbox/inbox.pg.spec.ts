/**
 * T-P-08（MC07）：InboxService 的写入与读取在真实 PostgreSQL 上验证（版本只增不减、去重、计数、已读、改派、卸载清理）。
 * 只在设置 INBOX_TEST_DATABASE_URL 时运行：在该库中建一个临时 schema（含最小的 jz_users、jz_installed_apps），
 * 执行两次 055 迁移，结束后删除整个 schema。
 */
import * as fs from 'fs';
import * as path from 'path';
import { Pool, PoolClient } from 'pg';
import { InboxService } from './inbox.service';

const DB_URL = process.env.INBOX_TEST_DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;
const MIGRATION = fs.readFileSync(path.join(__dirname, '../../db/migrations/055_inbox.sql'), 'utf-8');

suite('InboxService on PostgreSQL（MC07 / T-P-08）', () => {
  jest.setTimeout(30_000);
  const schema = `inbox_test_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
  let pool: Pool;
  let svc: InboxService;
  const events = { changed: jest.fn() };

  const task = (over: Record<string, unknown> = {}) => ({
    taskRef: 'wf:t1', version: 1, assigneeId: 'u1', kind: 'approval', status: 'pending', title: '审批订单 SO-1', ...over,
  });

  beforeAll(async () => {
    const admin = new Pool({ connectionString: DB_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new Pool({ connectionString: DB_URL, max: 4, options: `-c search_path=${schema}` });
    await pool.query(`CREATE TABLE jz_users (id TEXT PRIMARY KEY, status TEXT NOT NULL DEFAULT 'active')`);
    await pool.query(`CREATE TABLE jz_installed_apps (app_id TEXT PRIMARY KEY, name JSONB)`);
    await pool.query(`INSERT INTO jz_users (id, status) VALUES ('u1','active'), ('u2','active'), ('u3','disabled')`);
    await pool.query(`INSERT INTO jz_installed_apps (app_id, name) VALUES ('app.a', '{"zh":"应用 A"}')`);
    await pool.query(MIGRATION);
    const db = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as any[]),
      transaction: async <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(client);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
    };
    const none = {} as any;
    svc = new InboxService(db as any, none, none, none, none, none, none, events as any);
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new Pool({ connectionString: DB_URL, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  beforeEach(async () => {
    events.changed.mockClear();
    await pool.query('DELETE FROM jz_inbox_messages');
    await pool.query('DELETE FROM jz_inbox_tasks');
  });

  // T-P-08-C01
  it('C01: the migration creates both tables with their unique constraints and can run again', async () => {
    await expect(pool.query(MIGRATION)).resolves.toBeDefined();
    const { rows } = await pool.query(
      `SELECT conname FROM pg_constraint c JOIN pg_namespace n ON n.oid = c.connamespace
       WHERE n.nspname = $1 AND contype = 'u' ORDER BY conname`, [schema]);
    expect(rows.map(r => r.conname)).toEqual(['uq_inbox_messages_dedup', 'uq_inbox_tasks_ref']);
  });

  // T-P-08-C02
  it('C02: upsertTask v2 then v1 keeps v2 and returns the current record', async () => {
    const v2 = await svc.upsertTask('app.a', task({ version: 2, title: 'v2' }));
    expect(v2).toEqual(expect.objectContaining({ applied: true }));
    const v1 = await svc.upsertTask('app.a', task({ version: 1, title: 'v1' }));
    expect(v1.applied).toBe(false);
    expect(v1.task).toEqual(expect.objectContaining({ id: v2.task.id, version: 2, title: 'v2' }));
    const same = await svc.upsertTask('app.a', task({ version: 2, title: 'v2 again' }));
    expect(same.applied).toBe(false);
    const { rows } = await pool.query('SELECT version, title FROM jz_inbox_tasks');
    expect(rows).toEqual([{ version: '2', title: 'v2' }]);
  });

  it('reassignment notifies both assignees; terminal statuses set completed_at, reopening clears it', async () => {
    const created = await svc.upsertTask('app.a', task());
    expect(events.changed).toHaveBeenCalledWith('u1', expect.objectContaining({
      counts: { openTasks: 1, urgentTasks: 0, unreadMessages: 0 }, taskIds: [created.task.id],
    }));
    events.changed.mockClear();
    const moved = await svc.upsertTask('app.a', task({ version: 2, assigneeId: 'u2', priority: 'urgent' }));
    expect(moved.task.assigneeId).toBe('u2');
    expect(events.changed.mock.calls.map(c => c[0]).sort()).toEqual(['u1', 'u2']);
    expect(await svc.counts('u1')).toEqual({ openTasks: 0, urgentTasks: 0, unreadMessages: 0 });
    expect(await svc.counts('u2')).toEqual({ openTasks: 1, urgentTasks: 1, unreadMessages: 0 });

    const done = await svc.upsertTask('app.a', task({ version: 3, assigneeId: 'u2', status: 'completed' }));
    expect(done.task.completedAt).not.toBeNull();
    expect(await svc.listTasks('u2', 'open')).toEqual([]);
    expect((await svc.listTasks('u2', 'done')).map(t => [t.taskRef, t.appName])).toEqual([['wf:t1', { zh: '应用 A' }]]);
    const reopened = await svc.upsertTask('app.a', task({ version: 4, assigneeId: 'u2', status: 'pending' }));
    expect(reopened.task.completedAt).toBeNull();
  });

  it('stores the bound appId, never one from the payload; the same taskRef in two apps is two tasks', async () => {
    await svc.clientFor('app.a').upsertTask({ ...task(), appId: 'app.b' } as any);
    await svc.clientFor('app.b').upsertTask(task() as any);
    const { rows } = await pool.query('SELECT app_id FROM jz_inbox_tasks ORDER BY app_id');
    expect(rows.map(r => r.app_id)).toEqual(['app.a', 'app.b']);
  });

  it('rejects unknown or disabled assignees and recipients without writing', async () => {
    await expect(svc.upsertTask('app.a', task({ assigneeId: 'nobody' }))).rejects.toThrow('Unknown or disabled users: nobody');
    await expect(svc.sendMessage('app.a', { userIds: ['u1', 'u3'], category: 'system', title: 'x' }))
      .rejects.toThrow('Unknown or disabled users: u3');
    const counts = await pool.query('SELECT (SELECT count(*) FROM jz_inbox_tasks)::int AS t, (SELECT count(*) FROM jz_inbox_messages)::int AS m');
    expect(counts.rows[0]).toEqual({ t: 0, m: 0 });
  });

  // T-P-08-C03
  it('C03: the same dedupKey sent twice produces one message per recipient', async () => {
    const msg = { userIds: ['u1', 'u2'], category: 'approval_result', title: '订单已确认', dedupKey: 'so-1:confirmed' };
    const first = await svc.sendMessage('app.a', msg);
    expect(first.ids).toHaveLength(2);
    expect(first.deduplicated).toBe(0);
    const second = await svc.sendMessage('app.a', { ...msg, userIds: ['u1', 'u1', 'u2'] });
    expect(second).toEqual({ ids: [], deduplicated: 2 });
    expect((await pool.query('SELECT count(*)::int AS n FROM jz_inbox_messages')).rows[0].n).toBe(2);
    // 没有去重键时不去重；另一个应用的同一去重键不受影响
    await svc.sendMessage('app.a', { userIds: ['u1'], category: 'system', title: 'a' });
    await svc.sendMessage('app.a', { userIds: ['u1'], category: 'system', title: 'a' });
    await svc.sendMessage('app.b', msg);
    expect((await pool.query('SELECT count(*)::int AS n FROM jz_inbox_messages')).rows[0].n).toBe(6);
  });

  it('lists unread messages, hides expired ones, marks read and pushes counts without content', async () => {
    const sent = await svc.sendMessage('app.a', {
      userIds: ['u1'], category: 'alert', priority: 'urgent', title: '交期预警', summary: 'SO-1 晚 2 天',
      deepLink: { panelId: 'u001F1', route: '/so/1' },
    });
    await svc.sendMessage('app.a', { userIds: ['u1'], category: 'system', title: '已过期', expiresAt: '2000-01-01T00:00:00Z' });
    const payload = events.changed.mock.calls[0][1];
    expect(payload).toEqual({ counts: { openTasks: 0, urgentTasks: 0, unreadMessages: 1 }, messageIds: sent.ids });
    expect(JSON.stringify(payload)).not.toContain('交期预警');

    const list = await svc.listMessages('u1', true);
    expect(list.map(m => [m.title, m.deepLink, m.appName])).toEqual([['交期预警', { panelId: 'u001F1', route: '/so/1' }, { zh: '应用 A' }]]);
    expect(await svc.markRead('u2', sent.ids)).toEqual({ updated: 0, counts: { openTasks: 0, urgentTasks: 0, unreadMessages: 0 } });
    expect((await svc.markRead('u1', [...sent.ids, 'not-a-uuid'])).updated).toBe(1);
    expect(await svc.listMessages('u1', true)).toEqual([]);
    expect(await svc.listMessages('u1')).toHaveLength(1);
  });

  it('removeForApp deletes the app items and notifies the affected users', async () => {
    await svc.upsertTask('app.a', task());
    await svc.sendMessage('app.a', { userIds: ['u2'], category: 'system', title: 'x' });
    await svc.sendMessage('app.b', { userIds: ['u2'], category: 'system', title: 'y' });
    events.changed.mockClear();
    expect(await svc.removeForApp('app.a')).toEqual({ messages: 1, tasks: 1 });
    expect(events.changed.mock.calls.map(c => c[0]).sort()).toEqual(['u1', 'u2']);
    expect(await svc.counts('u2')).toEqual({ openTasks: 0, urgentTasks: 0, unreadMessages: 1 });
  });
});
