'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { getMainUrl } from '@/lib/env';
import { getSocket } from '@/lib/socket';
import {
  EMPTY_COUNTS, actionErrorText, applyTaskUpdate, markMessagesRead, mergeCounts, parseCounts, sameCounts,
  sortDoneTasks, sortMessages, sortOpenTasks,
  type InboxCounts, type InboxMessage, type InboxQuickAction, type InboxTask, type InboxView,
} from '@/lib/inbox';

const MAIN_URL = getMainUrl();
/** 一次写入可能连续推送多次（如创建待办后又发消息），合并后再重拉列表 */
const RELOAD_DELAY_MS = 300;

/** items 为 null 表示还没拉到；重拉时保留旧列表直到新结果到达 */
export interface InboxList<T> {
  items: T[] | null;
  error: boolean;
}

export interface InboxActionOutcome {
  ok: boolean;
  /** 成功时应用给出的结果说明 */
  message?: string;
  /** 失败时给用户看的原因 */
  error?: string;
  status?: number;
}

const EMPTY_LIST = { items: null, error: false } as const;

/**
 * 消息与待办（MC07）：计数常驻（铃铛），列表按需拉取。
 *
 * - watching 为抽屉当前显示的列表（关闭时为 null）：变为非空时拉取该列表；
 * - 服务端推送 inbox:changed（只含计数与 id）时直接更新计数，抽屉打开时再重拉当前列表；
 * - socket 重连后重拉计数，补上断线期间错过的推送。
 */
export function useInbox(token: string | null, watching: InboxView | null) {
  const [counts, setCounts] = useState<InboxCounts>(EMPTY_COUNTS);
  const [tasks, setTasks] = useState<InboxList<InboxTask>>(EMPTY_LIST);
  const [done, setDone] = useState<InboxList<InboxTask>>(EMPTY_LIST);
  const [messages, setMessages] = useState<InboxList<InboxMessage>>(EMPTY_LIST);

  // 换了登录用户时清空（在渲染中按前值调整，避免旧用户的数据闪现）
  const [owner, setOwner] = useState(token);
  if (owner !== token) {
    setOwner(token);
    setCounts(EMPTY_COUNTS);
    setTasks(EMPTY_LIST);
    setDone(EMPTY_LIST);
    setMessages(EMPTY_LIST);
  }

  // 每次计数更新（推送或接口返回）递增；拉取开始后若有更新的计数到达，旧的拉取结果作废
  const countsSeq = useRef(0);
  const listSeq = useRef<Record<InboxView, number>>({ tasks: 0, done: 0, messages: 0 });
  const watchingRef = useRef<InboxView | null>(watching);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const applyCounts = useCallback((next: InboxCounts) => {
    countsSeq.current += 1;
    setCounts(prev => (sameCounts(prev, next) ? prev : next));
  }, []);

  const loadCounts = useCallback(async () => {
    if (!token) return;
    const seq = ++countsSeq.current;
    try {
      const resp = await fetch(`${MAIN_URL}/api/inbox/summary`, { headers: { Authorization: `Bearer ${token}` } });
      if (!resp.ok) return;
      const next = parseCounts(await resp.json());
      if (next && seq === countsSeq.current) setCounts(prev => (sameCounts(prev, next) ? prev : next));
    } catch {
      // 网络错误：保持原计数，下次推送或重连时再取
    }
  }, [token]);

  const loadView = useCallback(async (view: InboxView) => {
    if (!token) return;
    const seq = ++listSeq.current[view];
    const path = view === 'messages' ? '/api/inbox/messages' : `/api/inbox/tasks?state=${view === 'done' ? 'done' : 'open'}`;
    let data: unknown = null;
    try {
      const resp = await fetch(`${MAIN_URL}${path}`, { headers: { Authorization: `Bearer ${token}` } });
      data = resp.ok ? await resp.json() : null;
    } catch {
      data = null;
    }
    if (seq !== listSeq.current[view]) return;
    if (!Array.isArray(data)) {
      // 拉取失败：保留已有列表，只在还没有列表时显示「加载失败」
      if (view === 'tasks') setTasks(s => ({ ...s, error: true }));
      else if (view === 'done') setDone(s => ({ ...s, error: true }));
      else setMessages(s => ({ ...s, error: true }));
      return;
    }
    if (view === 'tasks') setTasks({ items: sortOpenTasks(data as InboxTask[]), error: false });
    else if (view === 'done') setDone({ items: sortDoneTasks(data as InboxTask[]), error: false });
    else setMessages({ items: sortMessages(data as InboxMessage[]), error: false });
  }, [token]);

  const scheduleReload = useCallback(() => {
    clearTimeout(reloadTimer.current);
    if (!watchingRef.current) return;
    reloadTimer.current = setTimeout(() => {
      const view = watchingRef.current;
      if (view) void loadView(view);
    }, RELOAD_DELAY_MS);
  }, [loadView]);

  // 计数常驻：登录后拉一次；订阅推送与重连
  useEffect(() => {
    if (!token) return;
    // 与服务端同步：loadCounts 只在请求返回后（await 之后）更新状态
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadCounts();
    const s = getSocket(token);
    const onChanged = (payload: unknown) => {
      countsSeq.current += 1;
      setCounts(prev => mergeCounts(prev, payload));
      scheduleReload();
    };
    const onConnect = () => {
      void loadCounts();
      scheduleReload();
    };
    s.on('inbox:changed', onChanged);
    s.on('connect', onConnect);
    return () => {
      s.off('inbox:changed', onChanged);
      s.off('connect', onConnect);
      clearTimeout(reloadTimer.current);
    };
  }, [token, loadCounts, scheduleReload]);

  // 抽屉打开或切换列表时拉取（旧列表先显示，新结果到达后替换）
  useEffect(() => {
    watchingRef.current = watching;
    if (!watching || !token) return;
    // 与服务端同步：loadView、loadCounts 只在请求返回后（await 之后）更新状态
    // eslint-disable-next-line react-hooks/set-state-in-effect
    void loadView(watching);
    void loadCounts();
  }, [watching, token, loadView, loadCounts]);

  /** 执行待办的快捷动作；成功时立即更新列表（随后的推送会再按服务端结果重拉） */
  const runAction = useCallback(async (task: InboxTask, action: InboxQuickAction, input: string): Promise<InboxActionOutcome> => {
    if (!token) return { ok: false, status: 401, error: '登录已失效，请重新登录' };
    let resp: Response;
    try {
      resp = await fetch(
        `${MAIN_URL}/api/inbox/tasks/${encodeURIComponent(task.id)}/actions/${encodeURIComponent(action.id)}`,
        {
          method: 'POST',
          headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
          body: JSON.stringify({ input }),
        },
      );
    } catch {
      return { ok: false, status: 0, error: actionErrorText(0, null) };
    }
    const body = (await resp.json().catch(() => null)) as { task?: InboxTask; message?: unknown } | null;
    if (!resp.ok) {
      // 待办已结束、不存在或正被处理时，列表可能已过时
      if (resp.status === 404 || resp.status === 409) void loadView('tasks');
      return { ok: false, status: resp.status, error: actionErrorText(resp.status, body) };
    }
    const updated = body?.task;
    if (updated && typeof updated.id === 'string') {
      listSeq.current.tasks += 1; // 进行中的拉取可能是动作之前的状态，作废
      setTasks(s => (s.items ? { ...s, items: applyTaskUpdate(s.items, updated) } : s));
    }
    void loadCounts();
    return { ok: true, status: resp.status, message: typeof body?.message === 'string' ? body.message : undefined };
  }, [token, loadView, loadCounts]);

  /** 标为已读：ids 为 null 时全部标为已读 */
  const markRead = useCallback(async (ids: string[] | null) => {
    if (!token) return;
    const readAt = new Date().toISOString();
    listSeq.current.messages += 1;
    setMessages(s => (s.items ? { ...s, items: markMessagesRead(s.items, ids, readAt) } : s));
    try {
      const resp = await fetch(`${MAIN_URL}/api/inbox/messages/read`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(ids ? { ids } : { all: true }),
      });
      const next = parseCounts(resp.ok ? (await resp.json())?.counts : null);
      if (next) applyCounts(next);
      else void loadCounts();
    } catch {
      void loadCounts();
    }
  }, [token, applyCounts, loadCounts]);

  return { counts, tasks, done, messages, reload: loadView, runAction, markRead };
}

export type InboxState = ReturnType<typeof useInbox>;
