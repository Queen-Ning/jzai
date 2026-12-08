/**
 * 主台的对话框布局（界面微调 2026-12-06）：
 * - 打开面板时对话框的布局：面板绑定了智能体（侧栏数据的 agentId）时为分栏（对话框停靠在右侧，与原来相同）；
 *   没有绑定智能体时为最大化（面板占满宽度，对话框收起为可拖动的图标）。普通用户看不到的配对智能体，侧栏不下发 agentId，按未绑定处理。
 * - 收起后的对话图标：位置以内容区的右边距与下边距表示（窗口变宽变窄时贴着右下角），拖动后夹在内容区内，记在本机浏览器中。
 */

export type ChatLayout = 'aside' | 'maximized';

/** 打开面板时对话框的布局 */
export function chatLayoutFor(panel: { agentId?: string | null } | null | undefined): ChatLayout {
  return panel?.agentId ? 'aside' : 'maximized';
}

/** 对话图标的位置：距内容区右边与下边的像素 */
export interface BubblePos {
  right: number;
  bottom: number;
}

/** 对话图标的默认位置（原来的 right-5 bottom-5） */
export const DEFAULT_BUBBLE_POS: BubblePos = { right: 20, bottom: 20 };
/** 对话图标的边长 */
export const BUBBLE_SIZE = 48;
/** 本机记住的位置 */
export const BUBBLE_STORAGE_KEY = 'jz.chatBubblePos';
/** 按下后移动超过这个距离才算拖动（否则为点击，打开对话） */
export const BUBBLE_DRAG_THRESHOLD = 4;

/** 把位置夹在内容区内（四周留 margin）；内容区比图标还小时贴右下角 */
export function clampBubble(pos: BubblePos, box: { width: number; height: number }, size = BUBBLE_SIZE, margin = 8): BubblePos {
  const clamp = (v: number, max: number) => Math.round(Math.min(Math.max(v, margin), Math.max(margin, max)));
  return { right: clamp(pos.right, box.width - size - margin), bottom: clamp(pos.bottom, box.height - size - margin) };
}

/** 拖动：按下时的位置加上指针的位移（向右、向下移动时右边距与下边距减小） */
export function dragBubble(start: BubblePos, dx: number, dy: number): BubblePos {
  return { right: start.right - dx, bottom: start.bottom - dy };
}

/** 读本机记住的位置；没有或不合规时为 null */
export function parseBubblePos(raw: string | null | undefined): BubblePos | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<BubblePos>;
    if (typeof v?.right === 'number' && typeof v?.bottom === 'number' && Number.isFinite(v.right) && Number.isFinite(v.bottom)) return { right: v.right, bottom: v.bottom };
  } catch {
    /* 不合规的旧值 */
  }
  return null;
}
