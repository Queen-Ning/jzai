'use client';

/**
 * 收起的对话框：可拖动的圆形图标，点击打开对话。
 *
 * 行为规格来自 lib/chat-layout.ts（那里定义了尺寸、默认位置、拖拽阈值、存储键），
 * 这里只负责交互与渲染：
 *   - 位置以「内容区的右/下边距」表示，窗口缩放时自动夹回可视区
 *   - 位移小于 4px 视为点击（打开对话），超过才算拖动
 *   - 位置记在本机浏览器，下次进来还在原处
 *
 * 说明：原实现未随仓库提交，本文件按 chat-layout.ts 的契约与调用方要求还原。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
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

export interface ChatBubbleProps {
  /** 点击（非拖动）时触发 */
  onOpen: () => void;
  title?: string;
}

export default function ChatBubble({ onOpen, title = '打开对话' }: ChatBubbleProps) {
  const [pos, setPos] = useState<BubblePos>(DEFAULT_BUBBLE_POS);
  const posRef = useRef<BubblePos>(DEFAULT_BUBBLE_POS);
  const elRef = useRef<HTMLButtonElement>(null);
  const dragRef = useRef<{ start: BubblePos; x: number; y: number; moved: boolean } | null>(null);

  const commit = useCallback((next: BubblePos) => {
    posRef.current = next;
    setPos(next);
  }, []);

  /** 内容区尺寸：用它把图标夹在可视范围内 */
  const boxOf = () => {
    const parent = elRef.current?.parentElement;
    return {
      width: parent?.clientWidth || window.innerWidth,
      height: parent?.clientHeight || window.innerHeight,
    };
  };

  // 首帧恢复位置，并按当前容器夹一次（避免换了屏幕后跑到外面）
  useEffect(() => {
    const saved = parseBubblePos(localStorage.getItem(BUBBLE_STORAGE_KEY));
    commit(clampBubble(saved ?? DEFAULT_BUBBLE_POS, boxOf()));
  }, [commit]);

  // 窗口或容器变化时夹回
  useEffect(() => {
    const onResize = () => commit(clampBubble(posRef.current, boxOf()));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, [commit]);

  const handlePointerDown = (e: React.PointerEvent<HTMLButtonElement>) => {
    dragRef.current = { start: posRef.current, x: e.clientX, y: e.clientY, moved: false };
    e.currentTarget.setPointerCapture(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    if (!d) return;
    const dx = e.clientX - d.x;
    const dy = e.clientY - d.y;
    if (!d.moved && Math.hypot(dx, dy) < BUBBLE_DRAG_THRESHOLD) return;
    d.moved = true;
    commit(clampBubble(dragBubble(d.start, dx, dy), boxOf()));
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLButtonElement>) => {
    const d = dragRef.current;
    dragRef.current = null;
    if (!d) return;
    try {
      e.currentTarget.releasePointerCapture(e.pointerId);
    } catch {}
    if (d.moved) {
      try {
        localStorage.setItem(BUBBLE_STORAGE_KEY, JSON.stringify(posRef.current));
      } catch {}
    } else {
      onOpen();
    }
  };

  return (
    <button
      ref={elRef}
      type="button"
      title={title}
      aria-label={title}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => { dragRef.current = null; }}
      style={{ right: pos.right, bottom: pos.bottom, width: BUBBLE_SIZE, height: BUBBLE_SIZE }}
      className="absolute z-30 flex items-center justify-center rounded-full bg-white border border-gray-200 shadow-lg text-indigo-600 hover:text-indigo-700 hover:border-indigo-300 hover:shadow-xl transition-[color,border-color,box-shadow] cursor-grab active:cursor-grabbing select-none touch-none"
    >
      <Icon name="messages-square" size={22} />
    </button>
  );
}
