/**
 * T-P-19（MC12）：「应用」入口按授权过滤，托管应用随宿主授权状态显示或隐藏。
 * mock DbService 按 SQL 分派：应用表查询返回 apps，面板查询返回 panels（grantRole 由 grants 推出）。
 */
import { PanelService } from './panel.service';

const DAY = 24 * 3600 * 1000;
const NOW = Date.parse('2026-11-07T00:00:00Z');

interface AppRow {
  appId: string;
  status?: string;
  licenseReadonlyUntil?: Date | null;
  tags?: string[];
  manifestPanels?: Array<{ id: string }>;
}

interface PanelRow {
  id: string;
  app: string;
  sortOrder?: number;
  entryComponent?: string | null;
  mobile?: unknown;
  category?: string;
}

function setup(apps: AppRow[], panels: PanelRow[], grants: Array<{ user: string; panel: string }> = []) {
  const calls: Array<{ sql: string; params: any[] }> = [];
  const db = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      calls.push({ sql, params });
      if (sql.includes('to_regclass')) return { rows: [{ tbl: 'jz_installed_apps' }] };
      if (sql.includes('FROM jz_installed_apps a') && !sql.includes('FROM jz_panels')) {
        return {
          rows: apps
            .filter(a => ['active', 'license_expired'].includes(a.status ?? 'active'))
            .map(a => ({
              appId: a.appId,
              name: { zh: `应用 ${a.appId}` },
              version: '1.0.0',
              status: a.status ?? 'active',
              licenseReadonlyUntil: a.licenseReadonlyUntil ?? null,
              tags: a.tags ?? null,
              description: { zh: `${a.appId} 说明` },
              manifestPanels: a.manifestPanels ?? panels.filter(p => p.app === a.appId).map(p => ({ id: p.id })),
            })),
        };
      }
      if (sql.includes('FROM jz_panels p')) {
        const [userId, appIds] = params;
        return {
          rows: panels
            .filter(p => (p.category ?? 'third_party') === 'third_party' && (appIds as string[]).includes(p.app))
            .map(p => ({
              id: p.id,
              name: p.id,
              icon: '',
              permission: null,
              sortOrder: p.sortOrder ?? 100,
              sourceAppId: p.app,
              nameI18n: { zh: `功能 ${p.id}` },
              entryComponent: p.entryComponent === undefined ? `dist/${p.id}.js` : p.entryComponent,
              mobile: p.mobile ?? null,
              grantRole: grants.some(g => g.user === userId && g.panel === p.id) ? 'user' : null,
            })),
        };
      }
      return { rows: [] };
    }),
  } as any;
  const svc = new PanelService(db, {} as any);
  return { svc, calls, entries: (user: string, perms: string[] = []) => svc.getUserAppEntries(user, perms, NOW) };
}

const ids = (cards: Array<{ appId: string }>) => cards.map(c => c.appId);
const panelIds = (cards: Array<{ appId: string; entryPanels: Array<{ id: string }> }>, appId: string) =>
  cards.find(c => c.appId === appId)?.entryPanels.map(p => p.id);

describe('PanelService.getUserAppEntries（MC12 / T-P-19）', () => {
  // T-P-19-C01
  it('C01: an app card only contains the panels the user is granted', async () => {
    const s = setup([{ appId: 'app.a' }], [{ id: 'F1', app: 'app.a' }, { id: 'F2', app: 'app.a' }], [{ user: 'u1', panel: 'F1' }]);
    const cards = await s.entries('u1');
    expect(panelIds(cards, 'app.a')).toEqual(['F1']);
    expect(cards[0]).toEqual(expect.objectContaining({
      appId: 'app.a', version: '1.0.0', name: { zh: '应用 app.a' }, description: { zh: 'app.a 说明' },
      license: { state: 'valid', readonlyUntil: null },
    }));
    expect(cards[0].entryPanels[0]).toEqual({ id: 'F1', name: { zh: '功能 F1' }, icon: '', entryComponent: 'dist/F1.js', sortOrder: 100 });
    expect(cards[0].readonlyCause).toBeUndefined();
    // 与侧栏同一授权判定：同一段 LATERAL（双表、按面板 id 与 permission）
    const panelSql = s.calls.find(c => c.sql.includes('FROM jz_panels p'))!;
    expect(panelSql.sql).toContain('FROM jz_app_grants g');
    expect(panelSql.sql).toContain("rg.resource_type = 'panel'");
    expect(panelSql.sql).toContain("p.category = 'third_party'");
    expect(panelSql.params).toEqual(['u1', ['app.a']]);
  });

  // T-P-19-C02
  it('C02: an app without any grant for the user is not returned', async () => {
    const s = setup([{ appId: 'app.a' }, { appId: 'app.b' }],
      [{ id: 'F1', app: 'app.a' }, { id: 'B1', app: 'app.b' }], [{ user: 'u1', panel: 'F1' }]);
    expect(ids(await s.entries('u1'))).toEqual(['app.a']);
    expect(await s.entries('u2')).toEqual([]);
  });

  // T-P-19-C03
  it('C03: an administrator gets every panel of every usable app without grants', async () => {
    const s = setup(
      [{ appId: 'app.a' }, { appId: 'app.b' }, { appId: 'app.gone', status: 'failed' }],
      [{ id: 'F1', app: 'app.a' }, { id: 'F2', app: 'app.a' }, { id: 'B1', app: 'app.b' }, { id: 'X1', app: 'app.gone' }],
    );
    const cards = await s.entries('admin', ['sys:admin']);
    expect(ids(cards)).toEqual(['app.a', 'app.b']);
    expect(panelIds(cards, 'app.a')).toEqual(['F1', 'F2']);
  });

  // T-P-19-C04
  it('C04: a hosted app is hidden when its host is license_expired outside the read-only period', async () => {
    const apps: AppRow[] = [
      { appId: 'io.jzai.esuite', status: 'license_expired', licenseReadonlyUntil: null },
      { appId: 'jzs.order', tags: ['hosted-by:io.jzai.esuite'] },
    ];
    const s = setup(apps, [{ id: 'esMain', app: 'io.jzai.esuite' }, { id: 'ordMain', app: 'jzs.order' }]);
    expect(await s.entries('admin', ['sys:admin'])).toEqual([]);

    // 只读期已过同样隐藏
    apps[0].licenseReadonlyUntil = new Date(NOW - 1000);
    expect(await s.entries('admin', ['sys:admin'])).toEqual([]);
  });

  it('a hosted app is hidden when its host is not installed or not running (failed, upgrading)', async () => {
    const panels = [{ id: 'esMain', app: 'io.jzai.esuite' }, { id: 'ordMain', app: 'jzs.order' }];
    const hosted: AppRow = { appId: 'jzs.order', tags: ['hosted-by:io.jzai.esuite'] };
    expect(await setup([hosted], panels).entries('admin', ['sys:admin'])).toEqual([]);
    for (const status of ['failed', 'upgrading']) {
      const cards = await setup([{ appId: 'io.jzai.esuite', status }, hosted], panels).entries('admin', ['sys:admin']);
      expect(ids(cards)).toEqual([]);
    }
  });

  // T-P-19-C05
  it('C05: during the host read-only period the hosted app is returned with a read-only mark', async () => {
    const until = new Date(NOW + 10 * DAY);
    const s = setup([
      { appId: 'io.jzai.esuite', status: 'license_expired', licenseReadonlyUntil: until },
      { appId: 'jzs.order', tags: ['other', 'hosted-by:io.jzai.esuite'] },
    ], [{ id: 'esMain', app: 'io.jzai.esuite' }, { id: 'ordMain', app: 'jzs.order' }]);
    const cards = await s.entries('admin', ['sys:admin']);
    expect(ids(cards)).toEqual(['io.jzai.esuite', 'jzs.order']);
    expect(cards[0]).toEqual(expect.objectContaining({ license: { state: 'readonly', readonlyUntil: until.toISOString() }, readonlyCause: 'self' }));
    expect(cards[1]).toEqual(expect.objectContaining({
      license: { state: 'readonly', readonlyUntil: until.toISOString() }, readonlyCause: 'host', hostAppId: 'io.jzai.esuite',
    }));
  });

  it('a hosted app of a valid host is shown as valid with hostAppId', async () => {
    const s = setup([{ appId: 'io.jzai.esuite' }, { appId: 'jzs.order', tags: ['hosted-by:io.jzai.esuite'] }],
      [{ id: 'ordMain', app: 'jzs.order' }]);
    const cards = await s.entries('admin', ['sys:admin']);
    expect(cards).toEqual([expect.objectContaining({ appId: 'jzs.order', hostAppId: 'io.jzai.esuite', license: { state: 'valid', readonlyUntil: null } })]);
  });

  it('an app whose own license expired is returned only inside its read-only period', async () => {
    const until = new Date(NOW + DAY);
    const s = setup([
      { appId: 'app.ro', status: 'license_expired', licenseReadonlyUntil: until },
      { appId: 'app.off', status: 'license_expired', licenseReadonlyUntil: null },
    ], [{ id: 'R1', app: 'app.ro' }, { id: 'O1', app: 'app.off' }], [{ user: 'u1', panel: 'R1' }, { user: 'u1', panel: 'O1' }]);
    const cards = await s.entries('u1');
    expect(ids(cards)).toEqual(['app.ro']);
    expect(cards[0].license).toEqual({ state: 'readonly', readonlyUntil: until.toISOString() });
    // 到期且不在只读期的应用不进入面板查询
    expect(s.calls.find(c => c.sql.includes('FROM jz_panels p'))!.params[1]).toEqual(['app.ro']);
  });

  // T-P-19-C06
  it('C06: panels are ordered by manifest sortOrder (3, 1, 2 → 1, 2, 3), ties keep manifest order', async () => {
    const s = setup([{ appId: 'app.a', manifestPanels: [{ id: 'T2' }, { id: 'P3' }, { id: 'P1' }, { id: 'P2' }, { id: 'T1' }] }], [
      { id: 'P3', app: 'app.a', sortOrder: 3 },
      { id: 'P1', app: 'app.a', sortOrder: 1 },
      { id: 'P2', app: 'app.a', sortOrder: 2 },
      { id: 'T1', app: 'app.a', sortOrder: 100 },
      { id: 'T2', app: 'app.a', sortOrder: 100 },
    ]);
    expect(panelIds(await s.entries('admin', ['sys:admin']), 'app.a')).toEqual(['P1', 'P2', 'P3', 'T2', 'T1']);
  });

  it('skips panels without an entry component (they would open blank) and passes mobile through', async () => {
    const s = setup([{ appId: 'app.a' }], [
      { id: 'noEntry', app: 'app.a', entryComponent: null },
      { id: 'mob', app: 'app.a', mobile: { supported: true, layout: 'full' } },
    ]);
    const cards = await s.entries('admin', ['sys:admin']);
    expect(panelIds(cards, 'app.a')).toEqual(['mob']);
    expect(cards[0].entryPanels[0].mobile).toEqual({ supported: true, layout: 'full' });
    expect(cards[0].entryPanels[0]).not.toHaveProperty('agentId');
  });

  it('returns [] without querying panels when no app is usable, and when the app table does not exist', async () => {
    const s = setup([{ appId: 'app.x', status: 'license_expired' }], [{ id: 'X1', app: 'app.x' }]);
    expect(await s.entries('admin', ['sys:admin'])).toEqual([]);
    expect(s.calls.some(c => c.sql.includes('FROM jz_panels p'))).toBe(false);

    const db = { query: jest.fn(async () => ({ rows: [{ tbl: null }] })) } as any;
    await expect(new PanelService(db, {} as any).getUserAppEntries('u1', [])).resolves.toEqual([]);
    expect(db.query).toHaveBeenCalledTimes(1);
  });
});

describe('getUserSidebar 纳入只读期应用（MC11 / MC12，T-P-19）', () => {
  it('keeps panels of license_expired apps that are still inside the read-only period', async () => {
    const calls: string[] = [];
    const db = {
      query: jest.fn(async (sql: string) => {
        calls.push(sql);
        if (sql.includes('to_regclass')) return { rows: [{ tbl: 'jz_installed_apps' }] };
        return { rows: [] };
      }),
    } as any;
    await new PanelService(db, {} as any).getUserSidebar('u1', []);
    const sql = calls.find(s => s.includes('FROM jz_panels p'))!;
    expect(sql).toContain("a.status = 'active'");
    expect(sql).toContain("(a.status = 'license_expired' AND a.license_readonly_until > now())");
  });

  // T-P-19-C04 的侧栏一侧：深链与智能体导航按侧栏数据打开面板，托管应用须与「应用」入口一致
  it('drops panels of hosted apps whose host is unusable, keeps them while the host is active or read-only', async () => {
    const hostRows: Record<string, any> = {};
    const db = {
      query: jest.fn(async (sql: string, params: any[] = []) => {
        if (sql.includes('to_regclass')) return { rows: [{ tbl: 'jz_installed_apps' }] };
        if (sql.includes('FROM jz_panels p')) {
          return { rows: [
            { id: 'builtin1', category: 'builtin', permission: null, visible: true, sortOrder: 1, grantRole: null },
            { id: 'ordMain', category: 'third_party', sourceAppId: 'jzs.order', appTags: ['hosted-by:io.jzai.esuite'], visible: true, sortOrder: 2, grantRole: 'user' },
            { id: 'plain', category: 'third_party', sourceAppId: 'app.plain', appTags: null, visible: true, sortOrder: 3, grantRole: 'user' },
          ] };
        }
        if (sql.includes('FROM jz_installed_apps WHERE app_id = ANY')) {
          expect(params[0]).toEqual(['io.jzai.esuite']);
          return { rows: Object.values(hostRows) };
        }
        return { rows: [] };
      }),
    } as any;
    const svc = new PanelService(db, {} as any);
    const ids = async () => (await svc.getUserSidebar('u1', [])).map(i => i.id);

    hostRows.es = { appId: 'io.jzai.esuite', status: 'active', licenseReadonlyUntil: null };
    expect(await ids()).toEqual(['builtin1', 'ordMain', 'plain']);
    hostRows.es = { appId: 'io.jzai.esuite', status: 'license_expired', licenseReadonlyUntil: new Date(Date.now() + DAY) };
    expect(await ids()).toEqual(['builtin1', 'ordMain', 'plain']);
    hostRows.es = { appId: 'io.jzai.esuite', status: 'license_expired', licenseReadonlyUntil: null };
    expect(await ids()).toEqual(['builtin1', 'plain']);
    hostRows.es = { appId: 'io.jzai.esuite', status: 'upgrading', licenseReadonlyUntil: null };
    expect(await ids()).toEqual(['builtin1', 'plain']);
    delete hostRows.es;
    expect(await ids()).toEqual(['builtin1', 'plain']);
  });
});
