/**
 * T-P-01（MC01）：开发 MCP 调用以令牌签发人的用户身份做授权判定，并把身份带给工具。
 * 授权判定用真实 ResourceAccessService（meta 与 grants 存储为桩），覆盖管理员直通与无授权 fail-closed。
 */
import { DevMcpService } from './dev-mcp.service';
import { ResourceAccessService } from '../../authz/resource-access.service';

const ACTOR = 'dev-mcp:dtok_1';

const USERS: Record<string, { role_id: string; status: string; permissions: string[] }> = {
  u1: { role_id: 'admin', status: 'active', permissions: ['sys:admin'] },
  u2: { role_id: 'user', status: 'active', permissions: ['chat:use'] },
  u3: { role_id: 'admin', status: 'disabled', permissions: ['sys:admin'] },
};

function setup() {
  const apps = [{
    appId: 'io.jzai.esuite', status: 'active',
    manifest: { backend: { toolProviders: [{ toolIds: ['es_x'], mcpExposed: true }] } },
  }];
  const bridge = {
    getCatalog: () => [{ id: 'es_x', label: 'x', description: 'd', parameters: {} }],
    callTool: jest.fn(async () => ({ ok: true })),
  };
  const db = {
    query: jest.fn(async (sql: string, params: any[] = []) => {
      if (sql.includes('FROM jz_users u LEFT JOIN jz_roles')) {
        const u = USERS[params[0]];
        return { rows: u ? [{ id: params[0], ...u }] : [] };
      }
      if (sql.includes('jz_department_members')) {
        return { rows: params[0] === 'u1' ? [{ department_id: 'd1' }] : [] };
      }
      return { rows: [] };
    }),
  };
  const meta = { get: jest.fn(async () => null), getMany: jest.fn(async () => new Map()) };
  const grants = { hasGrant: jest.fn(async () => false), visibleIds: jest.fn(async () => new Set()) };
  const access = new ResourceAccessService(meta as any, grants as any);
  jest.spyOn(access, 'canView');
  const audit = { log: jest.fn(async () => undefined) };
  const uploads = { begin: jest.fn(() => ({ uploadId: 'upl_1', status: 'pending', createdAt: 'c', expiresAt: 'e' })) };
  const svc = new DevMcpService(
    db as any, {} as any, { findAll: jest.fn(async () => apps) } as any, audit as any,
    { encrypt: (v: string) => v, decrypt: (v: string) => v } as any,
    { get: jest.fn(() => bridge) } as any, uploads as any,
    { isAllowed: jest.fn(async () => true) } as any, access,
  );
  return { svc, bridge, db, meta, access, audit };
}

describe('T-P-01 开发 MCP 以签发人身份调用', () => {
  const enforce = process.env.AUTHZ_ENFORCE;
  beforeEach(() => { delete process.env.AUTHZ_ENFORCE; });
  afterAll(() => { if (enforce === undefined) delete process.env.AUTHZ_ENFORCE; else process.env.AUTHZ_ENFORCE = enforce; });

  it('C02：签发人为管理员 → 以签发人判定并放行；ToolBridge 收到带签发人身份的 dev-mcp 主体', async () => {
    const { svc, bridge, access, audit } = setup();
    await expect(svc.callTool('es_x', { a: 1 }, ACTOR, 'u1')).resolves.toEqual({ ok: true });

    expect(access.canView).toHaveBeenCalledWith('tool', 'es_x', expect.objectContaining({ type: 'user', userId: 'u1' }));
    const principal = (bridge.callTool.mock.calls[0] as any[])[2];
    expect(principal).toMatchObject({
      type: 'dev-mcp', principalId: ACTOR, userId: 'u1', delegatedBy: 'u1',
      roleIds: ['admin'], departmentIds: ['d1'], permissions: ['sys:admin'], scopes: ['app:invoke'], origin: 'dev-mcp',
    });
    expect(audit.log).toHaveBeenCalledWith('dev-mcp', 'dev_mcp_call', ACTOR, { tool: 'es_x', issuedBy: 'u1' });
  });

  it('C03：签发人不存在 → Dev token issuer not found，不调用 ToolBridge', async () => {
    const { svc, bridge } = setup();
    await expect(svc.callTool('es_x', {}, ACTOR, 'u9')).rejects.toThrow('Dev token issuer not found');
    expect(bridge.callTool).not.toHaveBeenCalled();
  });

  it('C04：签发人非管理员且无工具授权 → No tool grant for actor（真实 ResourceAccessService fail-closed）', async () => {
    const { svc, bridge, meta } = setup();
    await expect(svc.callTool('es_x', {}, ACTOR, 'u2')).rejects.toThrow('No tool grant for actor: es_x');
    expect(meta.get).toHaveBeenCalledWith('tool', 'es_x');
    expect(bridge.callTool).not.toHaveBeenCalled();
  });

  it('C05：内置工具 jd_upload_begin 不做授权检查，正常返回句柄', async () => {
    const { svc, db, access, audit } = setup();
    const result: any = await svc.callTool('jd_upload_begin', {}, ACTOR, 'u1');
    expect(result).toMatchObject({ uploadId: 'upl_1', uploadUrl: '/api/dev/uploads' });
    expect(access.canView).not.toHaveBeenCalled();
    expect(db.query).not.toHaveBeenCalled();
    expect(audit.log).toHaveBeenCalledWith('dev-mcp', 'dev_mcp_call', ACTOR, { tool: 'jd_upload_begin', issuedBy: 'u1' });
  });

  it('C09：签发人存在但已停用 → Dev token issuer not found，不调用 ToolBridge', async () => {
    const { svc, bridge, access } = setup();
    await expect(svc.callTool('es_x', {}, ACTOR, 'u3')).rejects.toThrow('Dev token issuer not found');
    expect(access.canView).not.toHaveBeenCalled();
    expect(bridge.callTool).not.toHaveBeenCalled();
  });
});
