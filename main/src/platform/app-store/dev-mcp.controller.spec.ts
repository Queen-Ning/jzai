/**
 * T-P-21（MC14）：开发 MCP 端点的 prompts 能力声明、scope 检查与分派；原有方法回归。
 */
import { NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DevMcpController } from './dev-mcp.controller';

function setup(scopes: string[] = ['read', 'invoke', 'manage'], enabled = true) {
  const devMcp = {
    isEnabled: jest.fn(() => enabled),
    verifyToken: jest.fn(async (token?: string) => (token === 'good' ? { tokenId: 'dtok_1', scopes, issuedBy: 'admin-1' } : null)),
    listTools: jest.fn(async () => [{ name: 'jd_x', description: 'x', inputSchema: {} }]),
    callTool: jest.fn(async () => ({ ok: true })),
    listResources: jest.fn(async () => [{ uri: 'jzdev://docs/a.md', name: 'a.md', mimeType: 'text/markdown' }]),
    readResource: jest.fn(async (uri: string) => ({ uri, mimeType: 'text/markdown', text: '# a' })),
    listPrompts: jest.fn(async () => [{ name: 'p_one', description: 'd', arguments: [] }]),
    getPrompt: jest.fn(async () => ({ description: 'd', messages: [{ role: 'user', content: { type: 'text', text: 't' } }] })),
    instructions: jest.fn(async (): Promise<string | undefined> => undefined),
  };
  const controller = new DevMcpController(devMcp as any, {} as any);
  const call = (method: string, params: unknown = {}, auth = 'Bearer good') => controller.mcp({ jsonrpc: '2.0', id: 7, method, params }, auth);
  return { devMcp, call, controller };
}

describe('DevMcpController prompts（MC14 / T-P-21）', () => {
  // T-P-21-C01
  it('C01: initialize declares tools, resources and prompts', async () => {
    const { call } = setup();
    const res: any = await call('initialize');
    expect(res).toEqual({
      jsonrpc: '2.0', id: 7,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {}, prompts: {} },
        serverInfo: { name: 'jianzhi-dev-mcp', version: '1.0.0' },
      },
    });
  });

  it('initialize returns the instructions of the packages when there are any (47 T-A-13)', async () => {
    const { call, devMcp } = setup();
    devMcp.instructions.mockResolvedValueOnce('【io.jzai.esuite】\n先调用 es_start');
    const res: any = await call('initialize');
    expect(res.result.instructions).toBe('【io.jzai.esuite】\n先调用 es_start');
    devMcp.instructions.mockRejectedValueOnce(new Error('boom'));
    expect(((await call('initialize')) as any).result.instructions).toBeUndefined();
  });

  it('dispatches prompts/list and prompts/get with the token actor and issuer', async () => {
    const { call, devMcp } = setup(['read']);
    await expect(call('prompts/list')).resolves.toEqual({
      jsonrpc: '2.0', id: 7, result: { prompts: [{ name: 'p_one', description: 'd', arguments: [] }] },
    });
    const got: any = await call('prompts/get', { name: 'p_one', arguments: { file: 'a.md' } });
    expect(got.result.messages[0].content.text).toBe('t');
    expect(devMcp.getPrompt).toHaveBeenCalledWith('p_one', { file: 'a.md' }, 'dev-mcp:dtok_1', 'admin-1');
    await call('prompts/get', { name: 'p_one' });
    expect(devMcp.getPrompt).toHaveBeenLastCalledWith('p_one', {}, 'dev-mcp:dtok_1', 'admin-1');
  });

  // T-P-21-C06
  it('C06: a token without read scope gets the missing-scope error for both methods', async () => {
    const { call, devMcp } = setup(['invoke', 'manage']);
    for (const method of ['prompts/list', 'prompts/get']) {
      await expect(call(method, { name: 'p_one' })).resolves.toEqual({
        jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'Dev token missing required scope: read' },
      });
    }
    expect(devMcp.listPrompts).not.toHaveBeenCalled();
    expect(devMcp.getPrompt).not.toHaveBeenCalled();
  });

  it('returns service errors with the -32000 convention', async () => {
    const { call, devMcp } = setup();
    devMcp.getPrompt.mockRejectedValueOnce(new Error('Missing required argument: file'));
    await expect(call('prompts/get', { name: 'p_one' })).resolves.toEqual({
      jsonrpc: '2.0', id: 7, error: { code: -32000, message: 'Missing required argument: file' },
    });
  });

  // T-P-21-C08（控制器部分）
  it('C08: existing methods keep their behaviour', async () => {
    const { call, devMcp } = setup();
    expect(((await call('ping')) as any).result).toEqual({});
    expect(((await call('tools/list')) as any).result.tools).toHaveLength(1);
    expect(((await call('tools/call', { name: 'jd_x', arguments: { a: 1 } })) as any).result)
      .toEqual({ content: [{ type: 'text', text: JSON.stringify({ ok: true }, null, 2) }] });
    expect(devMcp.callTool).toHaveBeenCalledWith('jd_x', { a: 1 }, 'dev-mcp:dtok_1', 'admin-1');
    expect(((await call('resources/list')) as any).result.resources).toHaveLength(1);
    expect(((await call('resources/read', { uri: 'jzdev://docs/a.md' })) as any).result.contents[0].text).toBe('# a');
    expect(await call('notifications/initialized')).toEqual({ jsonrpc: '2.0', id: 7, result: null });
    expect(((await call('nope')) as any).error.message).toBe('Method not supported: nope');
  });

  it('keeps install-like tools behind manage scope', async () => {
    const { call } = setup(['read', 'invoke']);
    expect(((await call('tools/call', { name: 'jd_install_app' })) as any).error.message)
      .toBe('Dev token missing required scope: manage');
  });

  it('rejects a bad token and a disabled endpoint before dispatch', async () => {
    const { call } = setup();
    await expect(call('prompts/list', {}, 'Bearer bad')).rejects.toBeInstanceOf(UnauthorizedException);
    const off = setup(['read'], false);
    await expect(off.call('prompts/list')).rejects.toBeInstanceOf(NotFoundException);
    expect(off.devMcp.verifyToken).not.toHaveBeenCalled();
  });
});
