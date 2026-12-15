/**
 * T-P-04（MC04）：网关只把确认请求转发给所属用户的会话；回复以当前连接的用户校验归属；
 * 超时关闭只发给收到过该请求的会话。用真实的 ConfirmationBridgeService。
 */
import { ChatGateway } from './agent.gateway';
import { ConfirmRequest, ConfirmationBridgeService } from '../support/confirmation-bridge.service';

const sleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

function setup(onContent: (bridge: ConfirmationBridgeService, sid: string, uid: string, content: string) => AsyncGenerator<any>) {
  const bridge = new ConfirmationBridgeService();
  const agentService: any = {
    processMessage: jest.fn((_agentId: string, sid: string, uid: string, content: string) => onContent(bridge, sid, uid, content)),
    getReuseWindowMinutes: () => 10,
    warmupAgent: async () => {},
    cancelAgent: () => {},
  };
  const sessionService: any = {
    getSession: async (id: string) => ({ id, agentType: 'main' }),
    getRecentSession: async () => null,
    createSession: async () => 'new-session',
    saveUserMessage: async () => {},
    saveMessage: async () => {},
    checkAndCompress: async () => {},
  };
  const analytics: any = { recordEvent: async () => {}, registerUser: () => {} };
  const userService: any = { verifyToken: () => null, decodeOem: () => null };
  const gateway = new ChatGateway(agentService, sessionService, userService, analytics, bridge, undefined, undefined);
  (gateway as any).server = { to: () => ({ emit: () => {} }) };

  const makeClient = (id: string, userId: string) => {
    const direct: { event: string; payload: any }[] = [];
    const client = {
      id, rooms: new Set<string>([id]),
      join: () => {}, leave: () => {},
      emit: (event: string, payload: any) => { direct.push({ event, payload }); },
      direct, handshake: { auth: {}, query: {}, headers: {} },
    } as any;
    (gateway as any).socketUsers.set(id, { id: userId, name: userId, principal: {} });
    return client;
  };
  return { bridge, gateway, makeClient };
}

/** 发起确认并等待结果的流；其他内容只输出几段文字 */
function confirmingStream(confirm: (bridge: ConfirmationBridgeService, sid: string, uid: string) => ConfirmRequest | null) {
  return async function* (bridge: ConfirmationBridgeService, sid: string, uid: string, content: string) {
    const req = content.includes('确认') ? confirm(bridge, sid, uid) : null;
    if (req) {
      try {
        const args = await bridge.requestConfirmation(req);
        yield { type: 'text_delta', text: `已确认 ${JSON.stringify(args)}` };
      } catch (err: any) {
        yield { type: 'text_delta', text: `未确认 ${err.message}` };
      }
    } else {
      for (let i = 0; i < 6; i++) { await sleep(20); yield { type: 'text_delta', text: `其他${i}` }; }
    }
    yield { type: 'done', model: 'mock', cost: 0, tokens: { input: 0, output: 0, total: 0 } };
  };
}

const events = (client: any, name: string) => client.direct.filter((d: any) => d.event === name).map((d: any) => d.payload);

describe('ChatGateway 确认按用户隔离（MC04 / T-P-04）', () => {
  jest.setTimeout(15000);

  // T-P-04-C05
  it('C05：u1、u2 会话并发，u1 的确认请求只发给 u1；u2 回复无效，u1 回复后流继续', async () => {
    const { bridge, gateway, makeClient } = setup(confirmingStream((_b, sid, uid) => ({
      confirmId: 'cf-u1', toolName: 'tool_x', args: { a: 1 }, parameters: [], userId: uid, sessionId: sid,
    })));
    const c1 = makeClient('sock-u1', 'u1');
    const c2 = makeClient('sock-u2', 'u2');

    const p2 = gateway.handleChatSend(c2, { conversationId: 'default', sessionId: 's-u2', content: '普通问题' } as any);
    await sleep(5);
    const p1 = gateway.handleChatSend(c1, { conversationId: 'default', sessionId: 's-u1', content: '需要确认' } as any);
    await sleep(30);

    const toU1 = events(c1, 'chat.confirm');
    expect(toU1).toHaveLength(1);
    expect(toU1[0]).toMatchObject({ confirmId: 'cf-u1', userId: 'u1', sessionId: 's-u1', timeoutSec: 300 });
    expect(events(c2, 'chat.confirm')).toHaveLength(0);

    // u2 的连接回复：归属校验不通过，请求仍挂起
    gateway.handleConfirmReply(c2, { confirmId: 'cf-u1', confirmed: true, editedArgs: { a: 'u2' } });
    expect(bridge.pendingCount()).toBe(1);
    // u1 的连接回复：完成
    gateway.handleConfirmReply(c1, { confirmId: 'cf-u1', confirmed: true, editedArgs: { a: 2 } });
    await Promise.all([p1, p2]);
    expect(bridge.pendingCount()).toBe(0);
    expect(events(c2, 'chat.confirm_dismiss')).toHaveLength(0);
  });

  it('同一用户的两个会话：确认只发给发起它的会话', async () => {
    const { bridge, gateway, makeClient } = setup(confirmingStream((_b, sid, uid) => ({
      confirmId: `cf-${sid}`, toolName: 'tool_x', args: {}, parameters: [], userId: uid, sessionId: sid,
    })));
    const tabA = makeClient('sock-a', 'u1');
    const tabB = makeClient('sock-b', 'u1');
    const pB = gateway.handleChatSend(tabB, { conversationId: 'default', sessionId: 's-b', content: '普通问题' } as any);
    await sleep(5);
    const pA = gateway.handleChatSend(tabA, { conversationId: 'default', sessionId: 's-a', content: '需要确认' } as any);
    await sleep(30);
    expect(events(tabA, 'chat.confirm').map((r: any) => r.confirmId)).toEqual(['cf-s-a']);
    expect(events(tabB, 'chat.confirm')).toHaveLength(0);
    gateway.handleConfirmReply(tabA, { confirmId: 'cf-s-a', confirmed: false });
    await Promise.all([pA, pB]);
    expect(bridge.pendingCount()).toBe(0);
  });

  it('超时：只有收到请求的会话收到 chat.confirm_dismiss，流以超时收尾', async () => {
    const { gateway, makeClient } = setup(confirmingStream((_b, sid, uid) => ({
      confirmId: 'cf-timeout', toolName: 'tool_x', args: {}, parameters: [], userId: uid, sessionId: sid, timeoutMs: 40,
    })));
    const c1 = makeClient('sock-u1', 'u1');
    const c2 = makeClient('sock-u2', 'u2');
    const p2 = gateway.handleChatSend(c2, { conversationId: 'default', sessionId: 's-u2', content: '普通问题' } as any);
    await sleep(5);
    const p1 = gateway.handleChatSend(c1, { conversationId: 'default', sessionId: 's-u1', content: '需要确认' } as any);
    await Promise.all([p1, p2]);
    expect(events(c1, 'chat.confirm_dismiss')).toEqual([{ conversationId: 'default', confirmId: 'cf-timeout' }]);
    expect(events(c2, 'chat.confirm_dismiss')).toHaveLength(0);
  });

  it('旧调用方（请求不带 userId 与 sessionId）：按旧行为转发给所有进行中的会话', async () => {
    const { gateway, makeClient } = setup(confirmingStream(() => ({
      confirmId: 'cf-legacy', toolName: 'tool_x', args: {}, parameters: [],
    })));
    const c1 = makeClient('sock-u1', 'u1');
    const c2 = makeClient('sock-u2', 'u2');
    const p2 = gateway.handleChatSend(c2, { conversationId: 'default', sessionId: 's-u2', content: '普通问题' } as any);
    await sleep(5);
    const p1 = gateway.handleChatSend(c1, { conversationId: 'default', sessionId: 's-u1', content: '需要确认' } as any);
    await sleep(30);
    expect(events(c1, 'chat.confirm')).toHaveLength(1);
    expect(events(c2, 'chat.confirm')).toHaveLength(1);
    gateway.handleConfirmReply(c2, { confirmId: 'cf-legacy', confirmed: true, editedArgs: {} });
    await Promise.all([p1, p2]);
  });
});
