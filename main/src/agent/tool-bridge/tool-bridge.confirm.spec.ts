/**
 * T-P-05（MC04）：ToolBridge 对声明 confirm 的应用工具统一发起人工确认。
 */
import { ToolBridgeService, CONFIRM_REJECTED, CONFIRM_UNAVAILABLE, confirmParametersOf } from './tool-bridge.service';
import { DynamicToolProviderRegistry } from './dynamic-tool-provider.registry';
import type { ToolProvider } from './tool-provider.interface';
import { ConfirmRequest, ConfirmationBridgeService } from '../support/confirmation-bridge.service';
import {
  createDevMcpPrincipal, createInvocationPrincipal, createServicePrincipal, createSystemPrincipal,
} from '../../platform/app-store/runtime/invocation-principal';

const PARAMS = {
  type: 'object',
  properties: { x: { type: 'number', description: '数量' }, note: { type: 'string' } },
  required: ['x'],
};

const admin = (userId = 'u1') => createInvocationPrincipal({
  type: 'user', principalId: `user:${userId}`, userId, permissions: ['sys:admin'], origin: 'test', issuedAt: Date.now(),
});

function setup(opts: { confirm?: boolean; bridge?: any; staticConfirm?: boolean } = {}) {
  const execute = jest.fn(async (_id: string, params: any) => ({ content: [{ type: 'text', text: JSON.stringify(params) }] }));
  const appProvider: ToolProvider = {
    toolIds: ['app_tool'],
    getCatalog: () => [],
    createTools: async () => [{
      name: 'app_tool', description: '删除记录', parameters: PARAMS, execute,
      ...(opts.confirm === false ? {} : { confirm: true }),
    }],
  };
  const staticExecute = jest.fn(async () => ({ content: [{ type: 'text', text: 'static ok' }] }));
  const staticProvider: ToolProvider = {
    toolIds: ['builtin_tool'],
    getCatalog: () => [],
    createTools: async () => [{ name: 'builtin_tool', description: '', parameters: {}, execute: staticExecute, confirm: opts.staticConfirm ?? true }],
  };
  const registry = new DynamicToolProviderRegistry();
  registry.register('app_1', [appProvider]);
  const bridge = opts.bridge === undefined ? new ConfirmationBridgeService() : opts.bridge;
  const toolBridge = new ToolBridgeService(
    [staticProvider], registry, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
    bridge ?? undefined,
  );
  return { toolBridge, bridge, execute, staticExecute };
}

/** 收到确认请求时按 reply 回复（以请求所属用户为回复者） */
function autoReply(bridge: ConfirmationBridgeService, reply: (req: ConfirmRequest) => [boolean, Record<string, any>?]) {
  const seen: ConfirmRequest[] = [];
  bridge.events.on('confirm_request', (req: ConfirmRequest) => {
    seen.push(req);
    const [ok, edited] = reply(req);
    setImmediate(() => bridge.handleReply(req.confirmId, ok, edited, req.userId));
  });
  return seen;
}

describe('ToolBridge 应用工具强制确认（MC04 / T-P-05）', () => {
  beforeEach(async () => { /* each test builds its own bridge */ });

  // T-P-05-C01
  it('C01：用户主体，确认桥返回 { x: 2 } → 工具以 { x: 2 } 执行', async () => {
    const { toolBridge, bridge, execute } = setup();
    await toolBridge.init({});
    const seen = autoReply(bridge, () => [true, { x: 2 }]);
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: admin(), sessionId: 's1' });
    const result = await tool.execute('call-1', { x: 1, note: 'n' });

    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][1]).toEqual({ x: 2 });
    expect(result.content[0].text).toBe('{"x":2}');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      toolName: 'app_tool', args: { x: 1, note: 'n' }, description: '删除记录', userId: 'u1', sessionId: 's1',
      parameters: [{ name: 'x', type: 'number', required: true, description: '数量' }, { name: 'note', type: 'string' }],
    });
    expect(seen[0].confirmId).toMatch(/^app_app_tool_\d+_[0-9a-f]{8}$/);
  });

  it('确认时未回传参数（空对象）→ 沿用原参数执行', async () => {
    const { toolBridge, bridge, execute } = setup();
    await toolBridge.init({});
    autoReply(bridge, () => [true, undefined]);
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: admin(), sessionId: 's1' });
    await tool.execute('call-1', { x: 5 });
    expect(execute.mock.calls[0][1]).toEqual({ x: 5 });
  });

  // T-P-05-C02
  it('C02：用户取消 → CONFIRM_REJECTED，工具未执行；带 __confirmCancelled 与 __userCancelled', async () => {
    const { toolBridge, bridge, execute } = setup();
    await toolBridge.init({});
    autoReply(bridge, () => [false]);
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: admin(), sessionId: 's1' });
    const result = await tool.execute('call-1', { x: 1 });
    expect(execute).not.toHaveBeenCalled();
    expect(result.details.__error.code).toBe(CONFIRM_REJECTED);
    expect(result.details.__confirmCancelled).toBe(true);
    expect(result.details.__userCancelled).toBe(true);
    expect(result.content[0].text).toContain(CONFIRM_REJECTED);
  });

  it('确认超时 → CONFIRM_REJECTED，__userCancelled 为 false（交给智能体继续处理）', async () => {
    const mockBridge = { requestConfirmation: jest.fn().mockRejectedValue(new Error('confirm_timeout')) };
    const { toolBridge, execute } = setup({ bridge: mockBridge });
    await toolBridge.init({});
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: admin(), sessionId: 's1' });
    const result = await tool.execute('call-1', { x: 1 });
    expect(execute).not.toHaveBeenCalled();
    expect(result.details.__error.code).toBe(CONFIRM_REJECTED);
    expect(result.details.__userCancelled).toBe(false);
    expect(result.content[0].text).toContain('确认超时');
  });

  // T-P-05-C03
  it('C03：开发 MCP 主体 → CONFIRM_UNAVAILABLE，不调用确认桥', async () => {
    const mockBridge = { requestConfirmation: jest.fn() };
    const { toolBridge, execute } = setup({ bridge: mockBridge });
    await toolBridge.init({});
    const principal = createDevMcpPrincipal('dev-mcp:dtok_1', { userId: 'u1', permissions: ['sys:admin'] });
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal, sessionId: 's1' });
    const result = await tool.execute('call-1', { x: 1 });
    expect(result.details.__error.code).toBe(CONFIRM_UNAVAILABLE);
    expect(mockBridge.requestConfirmation).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('服务主体、直接调用（没有会话号）同样 CONFIRM_UNAVAILABLE', async () => {
    const mockBridge = { requestConfirmation: jest.fn() };
    const { toolBridge, execute } = setup({ bridge: mockBridge });
    await toolBridge.init({});
    const service = createServicePrincipal('io.jzai.x', 'bg', ['app:invoke']);
    const [svcTool] = await toolBridge.buildForAgent(['app_tool'], { principal: service, sessionId: 's1' });
    expect((await svcTool.execute('c', { x: 1 })).details.__error.code).toBe(CONFIRM_UNAVAILABLE);
    await expect(toolBridge.callTool('app_tool', { x: 1 }, admin())).rejects.toThrow(CONFIRM_UNAVAILABLE);
    expect(mockBridge.requestConfirmation).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('定时任务主体（origin = scheduler）→ 以 runAsUser 与任务会话发起确认', async () => {
    const mockBridge = { requestConfirmation: jest.fn().mockRejectedValue(new Error('user_cancelled')) };
    const { toolBridge } = setup({ bridge: mockBridge });
    await toolBridge.init({});
    const scheduler = createSystemPrincipal('scheduler', ['app:invoke']);
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: scheduler, userId: 'u7', sessionId: 'sched_t_1' });
    const result = await tool.execute('c', { x: 1 });
    expect(mockBridge.requestConfirmation).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u7', sessionId: 'sched_t_1' }));
    expect(result.details.__error.code).toBe(CONFIRM_REJECTED);
  });

  // T-P-05-C04
  it('C04：动态工具未声明 confirm → 不调用确认桥，直接执行', async () => {
    const mockBridge = { requestConfirmation: jest.fn() };
    const { toolBridge, execute } = setup({ confirm: false, bridge: mockBridge });
    await toolBridge.init({});
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: admin(), sessionId: 's1' });
    await tool.execute('c', { x: 1 });
    expect(mockBridge.requestConfirmation).not.toHaveBeenCalled();
    expect(execute.mock.calls[0][1]).toEqual({ x: 1 });
  });

  // T-P-05-C05
  it('C05：内置工具 confirm=true（非动态）→ 不调用确认桥（由工具自身确认）', async () => {
    const mockBridge = { requestConfirmation: jest.fn() };
    const { toolBridge, staticExecute } = setup({ bridge: mockBridge });
    await toolBridge.init({});
    const [tool] = await toolBridge.buildForAgent(['builtin_tool'], { principal: admin(), sessionId: 's1' });
    const result = await tool.execute('c', {});
    expect(mockBridge.requestConfirmation).not.toHaveBeenCalled();
    expect(staticExecute).toHaveBeenCalled();
    expect(result.content[0].text).toBe('static ok');
  });

  // T-P-05-C06
  it('C06：定时任务 skip_tool 模式 → buildForAgent 剔除 confirm 工具（现有行为）', async () => {
    const { toolBridge } = setup();
    await toolBridge.init({});
    const principal = createSystemPrincipal('scheduler', ['confirm:skip_tool', 'app:invoke']);
    const tools = await toolBridge.buildForAgent(['app_tool', 'builtin_tool'], { principal, userId: 'u1', sessionId: 'sched_t_1' });
    expect(tools.map(t => t.name)).toEqual([]);
    const { toolBridge: noConfirm } = setup({ confirm: false, staticConfirm: false });
    await noConfirm.init({});
    const kept = await noConfirm.buildForAgent(['app_tool', 'builtin_tool'], { principal, userId: 'u1', sessionId: 'sched_t_1' });
    expect(kept.map(t => t.name).sort()).toEqual(['app_tool', 'builtin_tool']);
  });

  // T-P-05-C07
  it('C07：授权检查失败 → FORBIDDEN，不弹确认', async () => {
    const mockBridge = { requestConfirmation: jest.fn() };
    const { toolBridge, execute } = setup({ bridge: mockBridge });
    await toolBridge.init({});
    const user = createInvocationPrincipal({ type: 'user', principalId: 'user:u2', userId: 'u2', origin: 'test', issuedAt: Date.now() });
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: user, sessionId: 's2' });
    const result = await tool.execute('c', { x: 1 });
    expect(result.details.__error.code).toBe('FORBIDDEN');
    expect(mockBridge.requestConfirmation).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });

  it('确认桥未接线（直构）→ 跳过确认直接执行，只告警一次', async () => {
    const { toolBridge, execute } = setup({ bridge: null });
    await toolBridge.init({});
    const warn = jest.spyOn((toolBridge as any).logger, 'warn').mockImplementation(() => {});
    const [tool] = await toolBridge.buildForAgent(['app_tool'], { principal: admin(), sessionId: 's1' });
    await tool.execute('c', { x: 1 });
    await tool.execute('c', { x: 1 });
    expect(execute).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.filter(c => String(c[0]).includes('ConfirmationBridgeService'))).toHaveLength(1);
  });

  it('confirmParametersOf：按 properties 与 required 生成参数列表；无 properties 时为空', () => {
    expect(confirmParametersOf(PARAMS)).toEqual([
      { name: 'x', type: 'number', required: true, description: '数量' },
      { name: 'note', type: 'string' },
    ]);
    expect(confirmParametersOf({ properties: { t: { type: ['string', 'null'] }, u: {} } })).toEqual([
      { name: 't', type: 'string' }, { name: 'u', type: 'string' },
    ]);
    expect(confirmParametersOf(undefined)).toEqual([]);
  });
});
