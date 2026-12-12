'use client';

/**
 * 消息与待办入口（MC07）：顶栏铃铛 + 未读徽标 + 下拉面板。
 *
 * 数据来自 GET /api/inbox/summary（lib/inbox.ts 注释里约定的接口）。
 * 注意：后端的 inbox 模块（main/src/platform/inbox）目前未随仓库提交，
 * 因此这里做降级处理——接口不可用时铃铛仍显示，面板给出空态，
 * 不会因为 404 在前端报错或反复重试。等后端就位后无需改这里即可生效。
 *
 * 说明：原实现未随仓库提交，本文件按 lib/inbox.ts 的类型与调用方要求还原。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { getMainUrl } from '@/lib/env';
import {
  EMPTY_COUNTS,
  badgeCount,
  badgeText,
  bellTitle,
  mergeCounts,
  sameCounts,
  type InboxCounts,
} from '@/lib/inbox';

const MAIN_URL = getMainUrl();

export interface InboxBellProps {
  token: string | null;
  /** 移动端：弹层改为全屏抽屉，按钮更小 */
  mobile?: boolean;
}

export default function InboxBell({ token, mobile = false }: InboxBellProps) {
  const [counts, setCounts] = useState<InboxCounts>(EMPTY_COUNTS);
  const [open, setOpen] = useState(false);
  const [unavailable, setUnavailable] = useState(false);
  const [tab, setTab] = useState<'todo' | 'messages' | 'done'>('todo');
  const boxRef = useRef<HTMLDivElement>(null);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const r = await fetch(`${MAIN_URL}/api/inbox/summary`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!r.ok) {
        // 后端未提供 inbox 模块时不显示徽标，避免误导
        setUnavailable(true);
        return;
      }
      const data = await r.json();
      setUnavailable(false);
      setCounts((cur) => {
        const next = mergeCounts(cur, data);
        return sameCounts(cur, next) ? cur : next;
      });
    } catch {
      setUnavailable(true);
    }
  }, [token]);

  useEffect(() => {
    load();
    // 轻量轮询：面板未打开时 60 秒一次，打开时 30 秒一次
    const timer = window.setInterval(load, open ? 30000 : 60000);
    return () => window.clearInterval(timer);
  }, [load, open]);

  // 点击外部关闭
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    return () => document.removeEventListener('mousedown', onDown);
  }, [open]);

  const total = badgeCount(counts);
  const dim = 'text-gray-400 hover:text-indigo-600 hover:bg-indigo-50';

  return (
    <div className="relative" ref={boxRef}>
      <button
        type="button"
        onClick={() => { setOpen((o) => !o); if (!open) load(); }}
        title={bellTitle(counts)}
        aria-label={bellTitle(counts)}
        className={`relative rounded-lg inline-flex items-center justify-center transition-colors ${dim} ${
          mobile ? 'w-7 h-7' : 'w-8 h-8'
        }`}
      >
        <Icon name="bell" size={mobile ? 17 : 18} />
        {total > 0 && (
          <span className="absolute -top-0.5 -right-0.5 min-w-[15px] h-[15px] px-1 rounded-full bg-red-500 text-white text-[9px] leading-[15px] text-center font-medium">
            {badgeText(total)}
          </span>
        )}
      </button>

      {/* 遮罩 */}
      <div
        className={`fixed inset-0 z-[54] bg-black/20 transition-opacity duration-300 ${
          open ? 'opacity-100' : 'opacity-0 pointer-events-none'
        }`}
        onClick={() => setOpen(false)}
      />

      {/* 右侧抽屉：常驻渲染，靠 translate 滑出 */}
      <div
        className={`fixed inset-y-0 right-0 z-[55] w-[420px] max-w-[92vw] bg-white shadow-2xl flex flex-col transition-transform duration-300 ease-out ${
          open ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
          <div className="px-3 py-2.5 border-b border-gray-100 flex items-center justify-between">
            <span className="text-sm font-semibold text-gray-800">消息与待办</span>
            <button
              onClick={() => setOpen(false)}
              className="text-gray-400 hover:text-gray-600"
              aria-label="关闭"
            >
              <Icon name="x" size={14} />
            </button>
          </div>

          {/* 三个页签：待办 / 消息 / 已办 */}
          <div className="flex border-b border-gray-100 shrink-0">
            {([
              ['todo', `待办${counts.openTasks ? ` ${counts.openTasks}` : ''}`],
              ['messages', `消息${counts.unreadMessages ? ` ${counts.unreadMessages}` : ''}`],
              ['done', '已办'],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                onClick={() => setTab(key)}
                className={`px-4 py-2.5 text-sm -mb-px border-b-2 transition-colors ${
                  tab === key
                    ? 'border-indigo-600 text-indigo-600 font-medium'
                    : 'border-transparent text-gray-500 hover:text-gray-700'
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          <div className="flex-1 overflow-y-auto">
            {unavailable ? (
              <div className="px-3 py-16 text-center">
                <div className="flex justify-center text-gray-300 mb-2">
                  <Icon name="bell" size={28} />
                </div>
                <div className="text-xs text-gray-400">消息中心暂不可用</div>
                <div className="text-[10px] text-gray-300 mt-1">服务端未启用该模块</div>
              </div>
            ) : tab === 'todo' ? (
              counts.openTasks === 0 ? (
                <div className="px-3 py-16 text-center">
                  <div className="flex justify-center text-gray-300 mb-2">
                    <Icon name="circle-check" size={30} />
                  </div>
                  <div className="text-sm text-gray-400">暂无待办</div>
                </div>
              ) : (
                <div className="p-4 text-sm text-gray-600">
                  有 {counts.openTasks} 项待办
                  {counts.urgentTasks > 0 && (
                    <span className="ml-2 text-[11px] text-red-500 inline-flex items-center gap-1">
                      <Icon name="triangle-alert" size={11} />紧急 {counts.urgentTasks}
                    </span>
                  )}
                  <div className="text-[11px] text-gray-400 mt-1">在对应应用里处理</div>
                </div>
              )
            ) : tab === 'messages' ? (
              counts.unreadMessages === 0 ? (
                <div className="px-3 py-16 text-center">
                  <div className="flex justify-center text-gray-300 mb-2">
                    <Icon name="mail" size={30} />
                  </div>
                  <div className="text-sm text-gray-400">暂无未读消息</div>
                </div>
              ) : (
                <div className="p-4 text-sm text-gray-600">
                  {counts.unreadMessages} 条未读消息
                  <div className="text-[11px] text-gray-400 mt-1">在对应应用里查看</div>
                </div>
              )
            ) : (
              <div className="px-3 py-16 text-center">
                <div className="flex justify-center text-gray-300 mb-2">
                  <Icon name="circle-check" size={30} />
                </div>
                <div className="text-sm text-gray-400">暂无已办</div>
              </div>
            )}
          </div>
      </div>
    </div>
  );
}
