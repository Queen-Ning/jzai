import { ForbiddenException } from '@nestjs/common';
import { BridgeArtifactInfo, CapabilityBridge, codeOfHostError } from './capability-bridge';
import { SandboxBridgeCall } from './sandbox.types';

const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;

function artifact(over: Partial<BridgeArtifactInfo> = {}): BridgeArtifactInfo {
  return {
    handle: 'h1', hostAppId: 'io.jzai.host', appId: 'com.acme.orders', version: '1.0.0', artifactId: 'pack',
    digest: D1, mode: 'bridged', capabilities: ['order.read', 'order.ship'], http: [{ connectionId: 'carrier', operationId: 'ship' }],
    ...over,
  };
}

function setup(handler?: (call: SandboxBridgeCall) => unknown) {
  const calls: SandboxBridgeCall[] = [];
  const audits: Array<{ action: string; detail: Record<string, unknown> }> = [];
  const http = jest.fn(async () => ({ status: 200, headers: {}, body: '{}' }));
  const bridge = new CapabilityBridge({
    handlerFor: host => (host === 'io.jzai.host' ? async (call: SandboxBridgeCall) => { calls.push(call); return handler ? handler(call) : { ok: true }; } : undefined),
    http,
    audit: (_host, action, detail) => { audits.push({ action, detail }); },
  });
  return { bridge, calls, audits, http };
}

const parse = (reply: { tag: string; val: string }) => ({ tag: reply.tag, val: JSON.parse(reply.val) });

describe('CapabilityBridge（MC16 / T-P-23）', () => {
  // T-P-23-C06
  it('C06: a capability the artifact requested but the host did not grant is refused before the host is called', async () => {
    const t = setup();
    t.bridge.open({ sessionId: 's1', artifact: artifact(), entry: 'run', policy: { capabilities: ['order.read'] }, maxBridgeCalls: 10, deadline: Date.now() + 5000 });
    const reply = parse(await t.bridge.call({ call: 's1', capability: 'order.ship', input: '{}' }));
    expect(reply).toEqual({ tag: 'err', val: expect.objectContaining({ code: 'PLUGIN_CAPABILITY_NOT_GRANTED' }) });
    expect(t.calls).toHaveLength(0);
    expect(t.audits).toEqual([{ action: 'sandbox_bridge_denied', detail: expect.objectContaining({ capability: 'order.ship', code: 'PLUGIN_CAPABILITY_NOT_GRANTED', digest: D1 }) }]);
  });

  it('a capability granted at invoke time but not requested by the artifact is also refused', async () => {
    const t = setup();
    t.bridge.open({ sessionId: 's1', artifact: artifact({ capabilities: ['order.read'] }), entry: 'run', policy: { capabilities: ['order.read', 'order.delete'] }, maxBridgeCalls: 10, deadline: Date.now() + 5000 });
    expect(parse(await t.bridge.call({ call: 's1', capability: 'order.delete', input: '{}' })).val.code).toBe('PLUGIN_CAPABILITY_NOT_GRANTED');
    expect(parse(await t.bridge.call({ call: 's1', capability: 'order.read', input: '{"id":1}' }))).toEqual({ tag: 'ok', val: { ok: true } });
    expect(t.calls).toHaveLength(1);
  });

  // T-P-23-C07
  it('C07: an approved capability still fails with FORBIDDEN when the host finds the user lacks permission', async () => {
    const t = setup(call => {
      if (call.userId !== 'manager') throw new ForbiddenException('当前用户没有发运权限');
      return { shipped: true };
    });
    t.bridge.open({ sessionId: 's1', artifact: artifact(), entry: 'run', userId: 'clerk', policy: { capabilities: ['order.ship'] }, maxBridgeCalls: 10, deadline: Date.now() + 5000 });
    const reply = parse(await t.bridge.call({ call: 's1', capability: 'order.ship', input: '{"orderId":"SO-1"}' }));
    expect(reply).toEqual({ tag: 'err', val: { code: 'FORBIDDEN', message: '当前用户没有发运权限' } });
    expect(t.calls[0]).toEqual(expect.objectContaining({ capability: 'order.ship', userId: 'clerk', input: { orderId: 'SO-1' }, digest: D1 }));
    expect(t.audits.map(a => a.detail.code)).toEqual(['FORBIDDEN']);
  });

  // T-P-23-C08（平台层：处理函数总能拿到正在运行的制品的真实 digest；批准按 digest 由宿主判定）
  it('C08: approvals keyed by digest do not carry over from d1 to d2 until re-approved', async () => {
    const approvals = new Map<string, Set<string>>([[D1, new Set(['order.ship'])]]);
    const policyFor = (digest: string) => ({ capabilities: [...(approvals.get(digest) ?? [])] });
    const t = setup(() => ({ shipped: true }));
    t.bridge.open({ sessionId: 'a', artifact: artifact({ digest: D1 }), entry: 'run', policy: policyFor(D1), maxBridgeCalls: 5, deadline: Date.now() + 5000 });
    expect(parse(await t.bridge.call({ call: 'a', capability: 'order.ship', input: '{}' })).tag).toBe('ok');
    t.bridge.open({ sessionId: 'b', artifact: artifact({ digest: D2, handle: 'h2', version: '1.1.0' }), entry: 'run', policy: policyFor(D2), maxBridgeCalls: 5, deadline: Date.now() + 5000 });
    expect(parse(await t.bridge.call({ call: 'b', capability: 'order.ship', input: '{}' })).val.code).toBe('PLUGIN_CAPABILITY_NOT_GRANTED');
    approvals.set(D2, new Set(['order.ship']));
    t.bridge.open({ sessionId: 'c', artifact: artifact({ digest: D2, handle: 'h2', version: '1.1.0' }), entry: 'run', policy: policyFor(D2), maxBridgeCalls: 5, deadline: Date.now() + 5000 });
    expect(parse(await t.bridge.call({ call: 'c', capability: 'order.ship', input: '{}' })).tag).toBe('ok');
    expect(t.calls.map(c => c.digest)).toEqual([D1, D2]);
  });

  it('enforces call counts, input size and JSON, passes a derived idempotency key and the context', async () => {
    const t = setup();
    t.bridge.open({
      sessionId: 's1', artifact: artifact(), entry: 'run', idempotencyKey: 'evt-9', context: { recordId: 'r1' },
      policy: { capabilities: [{ id: 'order.read', maxCalls: 2, maxInputBytes: 16 }] }, maxBridgeCalls: 10, deadline: Date.now() + 5000,
    });
    expect(parse(await t.bridge.call({ call: 's1', capability: 'order.read', input: 'not json' })).val.code).toBe('PLUGIN_BRIDGE_INPUT_INVALID');
    expect(parse(await t.bridge.call({ call: 's1', capability: 'order.read', input: JSON.stringify({ x: 'y'.repeat(20) }) })).val.code).toBe('PLUGIN_BRIDGE_INPUT_TOO_LARGE');
    await t.bridge.call({ call: 's1', capability: 'order.read', input: '1' });
    await t.bridge.call({ call: 's1', capability: 'order.read', input: '2' });
    expect(parse(await t.bridge.call({ call: 's1', capability: 'order.read', input: '3' })).val.code).toBe('PLUGIN_BRIDGE_CALL_LIMIT');
    expect(t.calls.map(c => c.idempotencyKey)).toEqual(['evt-9:order.read:1', 'evt-9:order.read:2']);
    expect(t.calls[0].context).toEqual({ recordId: 'r1' });
    const stats = t.bridge.close('s1');
    expect(stats).toEqual(expect.objectContaining({ total: 2, calls: { 'order.read': 2 } }));
    expect(parse(await t.bridge.call({ call: 's1', capability: 'order.read', input: '4' })).val.code).toBe('PLUGIN_BRIDGE_UNAVAILABLE');
  });

  it('times out slow host handlers and never lets pure artifacts use the bridge', async () => {
    const t = setup(() => new Promise(r => setTimeout(r, 500)));
    t.bridge.open({ sessionId: 's1', artifact: artifact(), entry: 'run', policy: { capabilities: [{ id: 'order.read', timeoutMs: 50 }] }, maxBridgeCalls: 10, deadline: Date.now() + 5000 });
    expect(parse(await t.bridge.call({ call: 's1', capability: 'order.read', input: '{}' })).val.code).toBe('PLUGIN_BRIDGE_TIMEOUT');
    t.bridge.open({ sessionId: 'p', artifact: artifact({ mode: 'pure', capabilities: [] }), entry: 'run', policy: { capabilities: ['order.read'] }, maxBridgeCalls: 10, deadline: Date.now() + 5000 });
    expect(parse(await t.bridge.call({ call: 'p', capability: 'order.read', input: '{}' })).val.code).toBe('PLUGIN_BRIDGE_UNAVAILABLE');
  });

  it('routes http calls only for granted operations', async () => {
    const t = setup();
    t.bridge.open({ sessionId: 's1', artifact: artifact(), entry: 'run', userId: 'u1', policy: { http: [{ connectionId: 'carrier', operationId: 'ship' }] }, maxBridgeCalls: 10, deadline: Date.now() + 5000 });
    expect(parse(await t.bridge.http({ call: 's1', connection: 'carrier', operation: 'track', request: '{}' })).val.code).toBe('PLUGIN_CAPABILITY_NOT_GRANTED');
    expect(t.http).not.toHaveBeenCalled();
    expect(parse(await t.bridge.http({ call: 's1', connection: 'carrier', operation: 'ship', request: '{"body":{}}' })).tag).toBe('ok');
    expect(t.http).toHaveBeenCalledWith(expect.objectContaining({ connectionId: 'carrier', operationId: 'ship', userId: 'u1', request: { body: {} } }));
  });

  it('maps host errors to stable codes', () => {
    expect(codeOfHostError(new ForbiddenException('no'))).toEqual({ code: 'FORBIDDEN', message: 'no' });
    expect(codeOfHostError(Object.assign(new Error('x'), { code: 'ORDER_LOCKED' }))).toEqual({ code: 'ORDER_LOCKED', message: 'x' });
    expect(codeOfHostError(Object.assign(new Error('gone'), { status: 404 })).code).toBe('NOT_FOUND');
    expect(codeOfHostError(new Error('boom')).code).toBe('PLUGIN_BRIDGE_HOST_ERROR');
  });
});
