/**
 * T-P-04（MC04）：确认桥的超时、按用户隔离与回复者校验。
 */
import {
  CONFIRM_CANCELLED, CONFIRM_TIMEOUT, ConfirmRequest, ConfirmationBridgeService, DEFAULT_CONFIRM_TIMEOUT_MS,
} from './confirmation-bridge.service';

const base = (over: Partial<ConfirmRequest> = {}): ConfirmRequest => ({
  confirmId: 'c1', toolName: 'tool_x', args: { a: 1 }, parameters: [], ...over,
});

/** Promise 是否仍挂起（下一个宏任务之前未完成） */
async function isPending(p: Promise<unknown>): Promise<boolean> {
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  await new Promise(r => setImmediate(r));
  return !settled;
}

describe('ConfirmationBridgeService（MC04 / T-P-04）', () => {
  it('默认等待 300 秒，并把 timeoutMs 随请求事件发出', () => {
    const bridge = new ConfirmationBridgeService();
    const seen: ConfirmRequest[] = [];
    bridge.events.on('confirm_request', (r: ConfirmRequest) => seen.push(r));
    const p = bridge.requestConfirmation(base({ userId: 'u1', sessionId: 's1' }));
    p.catch(() => {});
    expect(DEFAULT_CONFIRM_TIMEOUT_MS).toBe(300_000);
    expect(seen[0]).toMatchObject({ confirmId: 'c1', userId: 'u1', sessionId: 's1', timeoutMs: 300_000 });
    expect(bridge.handleReply('c1', false, undefined, 'u1')).toBe(true);
  });

  // T-P-04-C01
  it('C01：不回复 → 约 50 毫秒后以 confirm_timeout 拒绝，发出 confirm_timeout 事件，挂起表为空', async () => {
    const bridge = new ConfirmationBridgeService();
    const timeouts: string[] = [];
    bridge.events.on('confirm_timeout', (d: { confirmId: string }) => timeouts.push(d.confirmId));
    const started = Date.now();
    await expect(bridge.requestConfirmation(base({ userId: 'u1', timeoutMs: 50 }))).rejects.toThrow(CONFIRM_TIMEOUT);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(45);
    expect(elapsed).toBeLessThan(1000);
    expect(timeouts).toEqual(['c1']);
    expect(bridge.pendingCount()).toBe(0);
    // 超时后的迟到回复无效
    expect(bridge.handleReply('c1', true, {}, 'u1')).toBe(false);
  });

  // T-P-04-C02
  it('C02：请求属于 u1，u2 回复 → 返回 false，Promise 仍挂起', async () => {
    const bridge = new ConfirmationBridgeService();
    const p = bridge.requestConfirmation(base({ userId: 'u1' }));
    expect(bridge.handleReply('c1', true, { a: 9 }, 'u2')).toBe(false);
    expect(bridge.handleReply('c1', true, { a: 9 })).toBe(false); // 未知回复者同样无效
    expect(await isPending(p)).toBe(true);
    expect(bridge.pendingCount()).toBe(1);
    bridge.handleReply('c1', false, undefined, 'u1');
    await expect(p).rejects.toThrow(CONFIRM_CANCELLED);
  });

  // T-P-04-C03
  it('C03：u1 回复确认并编辑参数 → Promise 以编辑后的参数完成，超时不再触发', async () => {
    const bridge = new ConfirmationBridgeService();
    const timeouts: string[] = [];
    bridge.events.on('confirm_timeout', (d: { confirmId: string }) => timeouts.push(d.confirmId));
    const p = bridge.requestConfirmation(base({ userId: 'u1', timeoutMs: 30 }));
    expect(bridge.handleReply('c1', true, { a: 2 }, 'u1')).toBe(true);
    await expect(p).resolves.toEqual({ a: 2 });
    await new Promise(r => setTimeout(r, 60));
    expect(timeouts).toEqual([]);
    expect(bridge.pendingCount()).toBe(0);
  });

  it('u1 取消 → 以 user_cancelled 拒绝；确认不带参数 → 以空对象完成', async () => {
    const bridge = new ConfirmationBridgeService();
    const cancelled = bridge.requestConfirmation(base({ confirmId: 'cx', userId: 'u1' }));
    bridge.handleReply('cx', false, undefined, 'u1');
    await expect(cancelled).rejects.toThrow(CONFIRM_CANCELLED);
    const plain = bridge.requestConfirmation(base({ confirmId: 'cy', userId: 'u1' }));
    bridge.handleReply('cy', true, undefined, 'u1');
    await expect(plain).resolves.toEqual({});
  });

  // T-P-04-C04
  it('C04：请求不带 userId（旧调用方）→ 任意回复者或无回复者都按旧行为处理', async () => {
    const bridge = new ConfirmationBridgeService();
    const a = bridge.requestConfirmation(base({ confirmId: 'legacy-a' }));
    expect(bridge.handleReply('legacy-a', true, { b: 1 }, 'anyone')).toBe(true);
    await expect(a).resolves.toEqual({ b: 1 });
    const b = bridge.requestConfirmation(base({ confirmId: 'legacy-b' }));
    expect(bridge.handleReply('legacy-b', true, { b: 2 })).toBe(true);
    await expect(b).resolves.toEqual({ b: 2 });
  });

  it('未知 confirmId 的回复返回 false', () => {
    expect(new ConfirmationBridgeService().handleReply('nope', true)).toBe(false);
  });
});
