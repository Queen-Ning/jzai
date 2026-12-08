import { describe, it } from 'node:test';
import assert from 'node:assert';
import { BUBBLE_SIZE, chatLayoutFor, clampBubble, DEFAULT_BUBBLE_POS, dragBubble, parseBubblePos } from './chat-layout';

describe('打开面板时的对话框布局（界面微调 2026-12-06）', () => {
  it('绑定了智能体的面板为分栏；没有绑定（含普通用户看不到配对智能体、侧栏不下发 agentId）为最大化', () => {
    assert.strictEqual(chatLayoutFor({ agentId: 'data_master' }), 'aside');
    assert.strictEqual(chatLayoutFor({ agentId: null }), 'maximized');
    assert.strictEqual(chatLayoutFor({}), 'maximized');
    assert.strictEqual(chatLayoutFor(undefined), 'maximized');
  });
});

describe('对话图标的拖动', () => {
  it('向左上拖动时右边距与下边距增加', () => {
    assert.deepStrictEqual(dragBubble(DEFAULT_BUBBLE_POS, -100, -50), { right: 120, bottom: 70 });
    assert.deepStrictEqual(dragBubble({ right: 120, bottom: 70 }, 30, 10), { right: 90, bottom: 60 });
  });
  it('夹在内容区内：不出右下角，也不出左上角；内容区太小时贴右下角', () => {
    const box = { width: 1000, height: 600 };
    assert.deepStrictEqual(clampBubble({ right: -40, bottom: 2 }, box), { right: 8, bottom: 8 });
    assert.deepStrictEqual(clampBubble({ right: 5000, bottom: 5000 }, box), { right: 1000 - BUBBLE_SIZE - 8, bottom: 600 - BUBBLE_SIZE - 8 });
    assert.deepStrictEqual(clampBubble({ right: 300.4, bottom: 200.6 }, box), { right: 300, bottom: 201 });
    assert.deepStrictEqual(clampBubble({ right: 300, bottom: 300 }, { width: 30, height: 30 }), { right: 8, bottom: 8 });
  });
  it('本机记住的位置：合规的读出，缺失或不合规的为 null', () => {
    assert.deepStrictEqual(parseBubblePos('{"right":40,"bottom":90}'), { right: 40, bottom: 90 });
    assert.strictEqual(parseBubblePos(null), null);
    assert.strictEqual(parseBubblePos('oops'), null);
    assert.strictEqual(parseBubblePos('{"right":"1","bottom":2}'), null);
    assert.strictEqual(parseBubblePos('null'), null);
  });
});
