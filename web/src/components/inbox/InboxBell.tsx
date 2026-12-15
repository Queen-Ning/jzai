'use client';

import { useState } from 'react';
import { createPortal } from 'react-dom';
import { useInbox } from '@/hooks/useInbox';
import { badgeCount, badgeText, bellTitle, type InboxView } from '@/lib/inbox';
import InboxDrawer from './InboxDrawer';

/**
 * 页头铃铛（MC07）：数字为未结束的待办加未读消息，服务端推送 inbox:changed 时即时更新。
 * 点开后显示消息与待办抽屉（桌面端右侧抽屉，移动端全屏）。
 */
export default function InboxBell({ token, mobile = false }: { token: string | null; mobile?: boolean }) {
  const [open, setOpen] = useState(false);
  const [view, setView] = useState<InboxView>('tasks');
  const inbox = useInbox(token, open ? view : null);
  const { counts } = inbox;
  const n = badgeCount(counts);
  const title = bellTitle(counts);

  const show = () => {
    // 没有待办而有未读消息时直接显示消息
    setView(counts.openTasks === 0 && counts.unreadMessages > 0 ? 'messages' : 'tasks');
    setOpen(true);
  };

  if (!token) return null;

  return (
    <>
      <button
        type="button"
        onClick={show}
        title={title}
        aria-label={title}
        className={mobile
          ? 'relative w-9 h-9 flex items-center justify-center text-gray-500 active:bg-gray-100 rounded'
          : 'relative w-8 h-8 rounded-full flex items-center justify-center cursor-pointer text-gray-400 hover:text-indigo-600 hover:bg-indigo-50'}
      >
        <svg width={mobile ? 20 : 18} height={mobile ? 20 : 18} fill="none" viewBox="0 0 24 24" stroke="currentColor"
          strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9" />
          <path d="M10.3 21a1.94 1.94 0 0 0 3.4 0" />
        </svg>
        {n > 0 && (
          <span
            className={`absolute -top-0.5 -right-0.5 min-w-[16px] h-4 px-1 rounded-full text-white text-[10px] leading-4 text-center font-medium ${
              counts.urgentTasks > 0 ? 'bg-red-600 ring-2 ring-red-200' : 'bg-red-500'}`}
          >{badgeText(n)}</span>
        )}
      </button>
      {open && typeof document !== 'undefined' && createPortal(
        <InboxDrawer
          inbox={inbox}
          view={view}
          onViewChange={setView}
          onClose={() => setOpen(false)}
          mobile={mobile}
        />,
        document.body,
      )}
    </>
  );
}
