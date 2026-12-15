'use client';
/**
 * 收起的对话框图标（界面微调 2026-12-06）：图标与侧栏「对话」（ABC）一项相同（/icons/chat.svg）；可以拖动，
 * 按下后移动超过 4px 为拖动（松开后不打开），否则为点击（打开对话浮窗）。位置以内容区的右边距、下边距表示，
 * 夹在内容区内，记在本机浏览器（localStorage jz.chatBubblePos）；内容区尺寸变化时重新夹住。键盘回车、空格照常打开。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BUBBLE_DRAG_THRESHOLD,
  BUBBLE_SIZE,
  BUBBLE_STORAGE_KEY,
  DEFAULT_BUBBLE_POS,
  clampBubble,
  dragBubble,
  parseBubblePos,
  type BubblePos,
} from '@/lib/chat-layout';

function readPos(): BubblePos {
  if (typeof window === 'undefined') return DEFAULT_BUBBLE_POS;
  try {
    return parseBubblePos(window.localStorage.getItem(BUBBLE_STORAGE_KEY)) ?? DEFAULT_BUBBLE_POS;
  } catch {
    return DEFAULT_BUBBLE_POS;
  }
}
function writePos(pos: BubblePos): void {
  try {
    window.localStorage.setItem(BUBBLE_STORAGE_KEY, JSON.stringify(pos));
  } catch {
    /* 没有 localStorage 时只在本次有效 */
  }
}

export default function ChatBubble({ onOpen, title }: { onOpen: () => void; title: string }) {
  const ref = useRef<HTMLButtonElement>(null);
  // 只在面板最大化后挂载（不参与服务端渲染）：初始即读本机记住的位置，挂载后由 ResizeObserver 的首次回调夹在内容区内
  const [pos, setPos] = useState<BubblePos>(readPos);
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ x: number; y: number; start: BubblePos; last: BubblePos; moved: boolean; id: number } | null>(null);

  /** 内容区（定位的父元素）的尺寸 */
  const box = useCallback(() => {
    const parent = ref.current?.offsetParent as HTMLElement | null | undefined;
    return parent ? { width: parent.clientWidth, height: parent.clientHeight } : null;
  }, []);

  // 内容区尺寸变化（窗口、分栏；开始观察时也回调一次）时夹在内容区内
  useEffect(() => {
    const fit = (p: BubblePos) => {
      const b = box();
      return b ? clampBubble(p, b) : p;
    };
    const parent = ref.current?.offsetParent as HTMLElement | null | undefined;
    if (!parent || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => setPos(p => {
      const next = fit(p);
      return next.right === p.right && next.bottom === p.bottom ? p : next;
    }));
    ro.observe(parent);
    return () => ro.disconnect();
  }, [box]);

  const onPointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    drag.current = { x: e.clientX, y: e.clientY, start: pos, last: pos, moved: false, id: e.pointerId };
    e.currentTarget.setPointerCapture?.(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.abs(dx) <= BUBBLE_DRAG_THRESHOLD && Math.abs(dy) <= BUBBLE_DRAG_THRESHOLD) return;
    if (!d.moved) {
      d.moved = true;
      setDragging(true);
    }
    const b = box();
    const next = dragBubble(d.start, dx, dy);
    d.last = b ? clampBubble(next, b) : next;
    setPos(d.last);
  };
  const finish = (e: React.PointerEvent<HTMLButtonElement>, open: boolean) => {
    const d = drag.current;
    if (!d || d.id !== e.pointerId) return;
    drag.current = null;
    e.currentTarget.releasePointerCapture?.(e.pointerId);
    if (d.moved) {
      setDragging(false);
      writePos(d.last);
    } else if (open) onOpen();
  };

  return (
    <button
      ref={ref}
      type="button"
      data-role="chat-bubble"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={e => finish(e, true)}
      onPointerCancel={e => finish(e, false)}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen();
        }
      }}
      style={{ right: pos.right, bottom: pos.bottom, width: BUBBLE_SIZE, height: BUBBLE_SIZE, touchAction: 'none' }}
      className={`absolute z-40 rounded-full bg-white border border-gray-200 flex items-center justify-center shadow-lg select-none ${
        dragging ? 'cursor-grabbing scale-105' : 'cursor-grab hover:scale-105 hover:border-indigo-300 transition-transform'
      }`}
      title={title}
      aria-label={title}
    >
      <img src="/icons/chat.svg" alt="" width={28} height={28} draggable={false} className="pointer-events-none" />
    </button>
  );
}
