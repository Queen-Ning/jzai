'use client';

import { useEffect, useState } from 'react';
import { confirmDialog } from '@/components/AppDialog';
import { OPEN_PANEL_EVENT, type OpenPanelDetail } from '@/components/DynamicPanelLoader';
import { useI18n } from '@/i18n';
import type { InboxActionOutcome, InboxList, InboxState } from '@/hooks/useInbox';
import {
  MESSAGE_CATEGORY_LABEL, TASK_KIND_LABEL, TASK_STATUS_LABEL,
  appLabel, callableActions, formatDue, formatTime, inputProblem, needsConfirm, openActionLabel, openTargetOf,
  type InboxDeepLink, type InboxMessage, type InboxQuickAction, type InboxTask, type InboxView,
} from '@/lib/inbox';

interface Props {
  inbox: InboxState;
  view: InboxView;
  onViewChange: (view: InboxView) => void;
  onClose: () => void;
  /** 移动端全屏显示 */
  mobile: boolean;
}

/**
 * 消息与待办抽屉（MC07）：待办、消息、已办三个列表。
 * 待办卡片上可执行应用声明的快捷动作，或经深链打开应用页面（与 sdk.nav.open 走同一事件，移动端由 page.tsx 映射）。
 */
export default function InboxDrawer({ inbox, view, onViewChange, onClose, mobile }: Props) {
  const { locale } = useI18n();
  const { counts } = inbox;
  // 动作成功的说明显示在抽屉内（全局 toast 在右上角，会盖住抽屉顶部）
  // 用对象保存，同一句说明再次出现时也重新计时
  const [notice, setNotice] = useState<{ text: string } | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);

  useEffect(() => {
    if (!notice) return;
    const timer = setTimeout(() => setNotice(null), 3000);
    return () => clearTimeout(timer);
  }, [notice]);

  const openLink = (link: InboxDeepLink | null) => {
    const target = openTargetOf(link);
    if (!target) return;
    onClose();
    window.dispatchEvent(new CustomEvent<OpenPanelDetail>(OPEN_PANEL_EVENT, {
      detail: { panelId: target.panelId, route: target.route, from: 'inbox' },
    }));
  };

  const openMessage = (m: InboxMessage) => {
    if (!m.readAt) void inbox.markRead([m.id]);
    if (openTargetOf(m.deepLink)) openLink(m.deepLink);
  };

  const tabs: Array<{ id: InboxView; label: string; count?: number }> = [
    { id: 'tasks', label: '待办', count: counts.openTasks },
    { id: 'messages', label: '消息', count: counts.unreadMessages },
    { id: 'done', label: '已办' },
  ];

  const pad = mobile ? 'px-4' : 'px-3';

  return (
    <div className="fixed inset-0 z-[80]" role="dialog" aria-modal="true" aria-label="消息与待办">
      {!mobile && <div className="absolute inset-0 bg-black/20" onClick={onClose} />}
      <div className={mobile
        ? 'absolute inset-0 bg-white flex flex-col'
        : 'absolute right-0 top-0 bottom-0 w-[400px] max-w-full bg-white border-l border-gray-200 shadow-xl flex flex-col'}
      >
        {/* 标题栏 */}
        <div className={`flex items-center ${pad} border-b border-gray-200 shrink-0 ${
          mobile ? 'pt-[calc(0.75rem+env(safe-area-inset-top))] pb-3' : 'h-11'}`}
        >
          <span className="text-sm font-medium text-gray-900">消息与待办</span>
          <div className="flex-1" />
          {view === 'messages' && counts.unreadMessages > 0 && (
            <button type="button" onClick={() => void inbox.markRead(null)}
              className="text-xs text-indigo-600 hover:text-indigo-700 px-2 py-1 rounded hover:bg-indigo-50 mr-1">全部已读</button>
          )}
          <button type="button" onClick={onClose} aria-label="关闭"
            className={`text-gray-400 hover:text-gray-600 hover:bg-gray-100 rounded ${mobile ? 'p-2 -mr-2 text-base' : 'px-1.5 py-0.5 text-sm'}`}>✕</button>
        </div>

        {/* 列表切换 */}
        <div className={`flex gap-1 ${pad} border-b border-gray-100 shrink-0`}>
          {tabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              onClick={() => onViewChange(tab.id)}
              className={`relative px-3 ${mobile ? 'py-2.5' : 'py-2'} text-sm ${view === tab.id
                ? 'text-indigo-600 font-medium after:absolute after:left-2 after:right-2 after:bottom-0 after:h-0.5 after:bg-indigo-600 after:rounded'
                : 'text-gray-500 hover:text-gray-700'}`}
            >
              {tab.label}
              {!!tab.count && (
                <span className="ml-1 inline-block min-w-[16px] px-1 rounded-full bg-gray-100 text-gray-600 text-[10px] leading-4 text-center">
                  {tab.count > 99 ? '99+' : tab.count}
                </span>
              )}
            </button>
          ))}
        </div>

        {/* 列表 */}
        <div className={`flex-1 overflow-y-auto bg-gray-50 ${mobile ? 'p-3' : 'p-2.5'} space-y-2`}>
          {notice && (
            <div role="status" className="px-2.5 py-1.5 rounded bg-green-50 border border-green-100 text-xs text-green-700 break-words">
              ✓ {notice.text}
            </div>
          )}
          {view === 'tasks' && (
            <ListBody list={inbox.tasks} empty="暂无待办" onRetry={() => void inbox.reload('tasks')}>
              {inbox.tasks.items?.map(task => (
                <TaskCard key={task.id} task={task} locale={locale} mobile={mobile}
                  onRun={inbox.runAction} onDone={text => setNotice({ text })} onOpen={() => openLink(task.deepLink)} />
              ))}
            </ListBody>
          )}
          {view === 'messages' && (
            <ListBody list={inbox.messages} empty="暂无消息" onRetry={() => void inbox.reload('messages')}>
              {inbox.messages.items?.map(m => (
                <MessageCard key={m.id} message={m} locale={locale} onOpen={() => openMessage(m)} />
              ))}
            </ListBody>
          )}
          {view === 'done' && (
            <ListBody list={inbox.done} empty="暂无已办" onRetry={() => void inbox.reload('done')}>
              {inbox.done.items?.map(task => (
                <DoneCard key={task.id} task={task} locale={locale} onOpen={() => openLink(task.deepLink)} />
              ))}
            </ListBody>
          )}
        </div>
        {mobile && <div className="shrink-0 bg-gray-50 pb-[env(safe-area-inset-bottom)]" />}
      </div>
    </div>
  );
}

function ListBody({ list, empty, onRetry, children }: {
  list: InboxList<unknown>; empty: string; onRetry: () => void; children: React.ReactNode;
}) {
  if (list.items === null) {
    return list.error
      ? <StateText>加载失败，<button type="button" className="text-indigo-600 hover:underline" onClick={onRetry}>重试</button></StateText>
      : <StateText>加载中…</StateText>;
  }
  if (list.items.length === 0) return <StateText>{empty}</StateText>;
  return <>{children}</>;
}

function StateText({ children }: { children: React.ReactNode }) {
  return <div className="py-12 text-center text-xs text-gray-400">{children}</div>;
}

function Tag({ tone, children }: { tone: 'red' | 'blue' | 'gray'; children: React.ReactNode }) {
  const cls = tone === 'red' ? 'bg-red-50 text-red-600 border-red-100'
    : tone === 'blue' ? 'bg-indigo-50 text-indigo-600 border-indigo-100'
      : 'bg-gray-50 text-gray-500 border-gray-200';
  return <span className={`inline-block px-1.5 rounded border text-[10px] leading-4 shrink-0 ${cls}`}>{children}</span>;
}

function actionButtonClass(kind: InboxQuickAction['kind'], mobile: boolean): string {
  const size = mobile ? 'px-3 py-1.5 text-sm' : 'px-2.5 py-1 text-xs';
  if (kind === 'approve' || kind === 'submit') return `${size} rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50`;
  if (kind === 'reject') return `${size} rounded border border-red-200 text-red-600 bg-white hover:bg-red-50 disabled:opacity-50`;
  return `${size} rounded border border-gray-200 text-gray-700 bg-white hover:bg-gray-50 disabled:opacity-50`;
}

function TaskCard({ task, locale, mobile, onRun, onDone, onOpen }: {
  task: InboxTask;
  locale: string;
  mobile: boolean;
  onRun: (task: InboxTask, action: InboxQuickAction, input: string) => Promise<InboxActionOutcome>;
  /** 动作成功：在抽屉内显示结果说明 */
  onDone: (message: string) => void;
  onOpen: () => void;
}) {
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [inputFor, setInputFor] = useState<string | null>(null);
  const [inputValue, setInputValue] = useState('');
  const [inputError, setInputError] = useState<string | null>(null);
  // 应用更新了待办（版本变化）后，本地记下的上次失败原因不再适用
  const [seenVersion, setSeenVersion] = useState(task.version);
  if (seenVersion !== task.version) {
    setSeenVersion(task.version);
    setError(null);
  }

  const actions = callableActions(task);
  const openLabel = openActionLabel(task);
  const due = formatDue(task.dueAt);
  const shownError = error ?? task.lastError;
  const inputAction = inputFor ? actions.find(a => a.id === inputFor) ?? null : null;

  const run = async (action: InboxQuickAction) => {
    if (busy) return;
    if (action.input && inputFor !== action.id) {
      setInputFor(action.id);
      setInputValue('');
      setInputError(null);
      return;
    }
    const value = action.input ? inputValue : '';
    const problem = inputProblem(action, value);
    if (problem) { setInputError(problem); return; }
    if (needsConfirm(action)) {
      const ok = await confirmDialog(`「${action.label}」：${task.title}`, {
        title: `确认${action.label}`, confirmText: action.label, danger: action.kind === 'reject',
      });
      if (!ok) return;
    }
    setBusy(action.id);
    setError(null);
    const result = await onRun(task, action, value);
    setBusy(null);
    if (result.ok) {
      setInputFor(null);
      onDone(result.message || `已${action.label}`);
    } else {
      setError(result.error ?? '处理失败');
    }
  };

  return (
    <div className={`bg-white rounded-lg border p-3 ${task.priority === 'urgent' ? 'border-red-200' : 'border-gray-200'}`}>
      <div className="flex items-center gap-1.5 text-[11px] text-gray-400 min-w-0">
        <span className="truncate">{appLabel(task.appName, task.appId, locale)}</span>
        <span className="shrink-0">· {TASK_KIND_LABEL[task.kind] ?? task.kind}</span>
        {task.priority === 'urgent' && <Tag tone="red">紧急</Tag>}
        {task.status === 'in_progress' && <Tag tone="blue">{TASK_STATUS_LABEL.in_progress}</Tag>}
        {task.status === 'waiting' && <Tag tone="gray">{TASK_STATUS_LABEL.waiting}</Tag>}
        <div className="flex-1" />
        {due && <span className={`shrink-0 ${due.overdue ? 'text-red-500' : ''}`}>{due.text}</span>}
      </div>
      <div className="mt-1 text-sm font-medium text-gray-900 break-words">{task.title}</div>
      {task.subject?.label && <div className="mt-0.5 text-xs text-gray-500 break-words">{task.subject.label}</div>}
      {task.summaryFields.length > 0 && (
        <dl className="mt-2 grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-xs">
          {task.summaryFields.map((f, i) => (
            <div key={`${f.label}-${i}`} className="contents">
              <dt className="text-gray-400">{f.label}</dt>
              <dd className="text-gray-700 break-words">{f.value}</dd>
            </div>
          ))}
        </dl>
      )}
      {shownError && (
        <div className="mt-2 px-2 py-1.5 rounded bg-red-50 border border-red-100 text-xs text-red-600 break-words" role="alert">
          {shownError}
        </div>
      )}
      {inputAction?.input && (
        <div className="mt-2">
          <textarea
            value={inputValue}
            onChange={e => { setInputValue(e.target.value); setInputError(null); }}
            placeholder={`${inputAction.input.label ?? '内容'}${inputAction.input.required ? '（必填）' : ''}`}
            maxLength={inputAction.input.maxLength ?? 2000}
            rows={mobile ? 3 : 2}
            autoFocus
            className="w-full px-2 py-1.5 text-sm border border-gray-200 rounded focus:outline-none focus:border-indigo-400 resize-none"
          />
          {inputError && <div className="text-xs text-red-500 mt-0.5">{inputError}</div>}
        </div>
      )}
      {(actions.length > 0 || openLabel) && (
        <div className="mt-2.5 flex flex-wrap items-center gap-2">
          {inputAction ? (
            <>
              <button type="button" disabled={!!busy} onClick={() => void run(inputAction)} className={actionButtonClass(inputAction.kind, mobile)}>
                {busy === inputAction.id ? '处理中…' : `提交${inputAction.label}`}
              </button>
              <button type="button" disabled={!!busy} onClick={() => { setInputFor(null); setInputError(null); }}
                className={actionButtonClass('ack', mobile)}>取消</button>
            </>
          ) : actions.map(a => (
            <button key={a.id} type="button" disabled={!!busy} onClick={() => void run(a)} className={actionButtonClass(a.kind, mobile)}>
              {busy === a.id ? '处理中…' : a.label}
            </button>
          ))}
          <div className="flex-1" />
          {openLabel && (
            <button type="button" onClick={onOpen}
              className={`${mobile ? 'text-sm py-1.5' : 'text-xs py-1'} px-1 text-indigo-600 hover:text-indigo-700 hover:underline`}>
              {openLabel} ›
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function DoneCard({ task, locale, onOpen }: { task: InboxTask; locale: string; onOpen: () => void }) {
  const openLabel = openActionLabel(task);
  return (
    <div className="bg-white rounded-lg border border-gray-200 p-3">
      <div className="flex items-center gap-1.5 text-[11px] text-gray-400 min-w-0">
        <span className="truncate">{appLabel(task.appName, task.appId, locale)}</span>
        <span className="shrink-0">· {TASK_KIND_LABEL[task.kind] ?? task.kind}</span>
        <Tag tone="gray">{TASK_STATUS_LABEL[task.status] ?? task.status}</Tag>
        <div className="flex-1" />
        <span className="shrink-0">{formatTime(task.completedAt ?? task.updatedAt)}</span>
      </div>
      <div className="mt-1 text-sm text-gray-700 break-words">{task.title}</div>
      {openLabel && (
        <div className="mt-1.5 text-right">
          <button type="button" onClick={onOpen} className="text-xs text-indigo-600 hover:text-indigo-700 hover:underline px-1 py-0.5">
            {openLabel} ›
          </button>
        </div>
      )}
    </div>
  );
}

function MessageCard({ message, locale, onOpen }: { message: InboxMessage; locale: string; onOpen: () => void }) {
  const unread = !message.readAt;
  const canOpen = !!openTargetOf(message.deepLink);
  return (
    <button
      type="button"
      onClick={onOpen}
      className={`w-full text-left bg-white rounded-lg border p-3 hover:border-indigo-200 ${
        message.priority === 'urgent' && unread ? 'border-red-200' : 'border-gray-200'}`}
    >
      <div className="flex items-center gap-1.5 text-[11px] text-gray-400 min-w-0">
        {unread && <span className="w-1.5 h-1.5 rounded-full bg-red-500 shrink-0" aria-label="未读" />}
        <span className="truncate">{appLabel(message.appName, message.appId, locale)}</span>
        <span className="shrink-0">· {MESSAGE_CATEGORY_LABEL[message.category] ?? message.category}</span>
        {message.priority === 'urgent' && <Tag tone="red">紧急</Tag>}
        <div className="flex-1" />
        <span className="shrink-0">{formatTime(message.createdAt)}</span>
      </div>
      <div className={`mt-1 text-sm break-words ${unread ? 'font-medium text-gray-900' : 'text-gray-600'}`}>{message.title}</div>
      {message.summary && <div className="mt-0.5 text-xs text-gray-500 line-clamp-2 break-words">{message.summary}</div>}
      {canOpen && <div className="mt-1 text-[11px] text-indigo-500">查看 ›</div>}
    </button>
  );
}
