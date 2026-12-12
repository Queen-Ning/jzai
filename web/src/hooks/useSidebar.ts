'use client';

import { useState, useEffect, useCallback } from 'react';

import { getMainUrl } from '@/lib/env';
import { getSocket } from '@/lib/socket';
const MAIN_URL = getMainUrl();

export interface SidebarPanel {
  id: string;
  name: string;
  icon: string;
  visible: boolean;
  groupName: string;
  sortOrder: number;
  isBuiltin: boolean;
  category?: string;
  agentId?: string | null;
  /** 面板配对智能体的显示名/图标（仅显示元数据，见 panel.service.ts） */
  agentName?: string;
  agentIcon?: string;
  uninstallable?: boolean;
  nameI18n?: { zh?: string; en?: string } | null;
  sourceAppId?: string | null;
  entryComponent?: string | null;
  appVersion?: string | null;
  keepAlive?: boolean;
  messageSchema?: string | null;
  /** P4 移动端声明（/api/sidebar 的 mobile 字段，T4.1 激活链写入） */
  mobile?: { supported: boolean; entryComponent?: string; layout?: 'full' | 'sheet' } | null;
}

export function useSidebar(token?: string | null) {
  const [panels, setPanels] = useState<SidebarPanel[]>([]);
  const [loading, setLoading] = useState(true);

  // 已完成拉取的令牌：首页深链（MC06）须等当前令牌的面板列表到达后再解析，避免误判「面板不存在」
  const [loadedToken, setLoadedToken] = useState<string | null>(null);

  const load = useCallback(async () => {
    if (!token) { setPanels([]); setLoading(false); setLoadedToken(null); return; }
    try {
      const resp = await fetch(`${MAIN_URL}/api/sidebar`, {
        headers: { 'Authorization': `Bearer ${token}` },
      });
      const data = await resp.json();
      if (Array.isArray(data)) setPanels(data);
    } catch {}
    setLoading(false);
    setLoadedToken(token);
  }, [token]);

  useEffect(() => { load(); }, [load]);

  // 面板热重载：安装/升级完成后服务端广播 app:updated，
  // 重拉 sidebar——appVersion 变化使面板 assets URL(?v=) 变化，ESM 自动重 import
  useEffect(() => {
    if (!token) return;
    const s = getSocket(token);
    const onAppUpdated = () => { void load(); };
    s.on('app:updated', onAppUpdated);
    return () => { s.off('app:updated', onAppUpdated); };
  }, [token, load]);

  const save = useCallback(async (items: SidebarPanel[]) => {
    if (!token) return;
    setPanels(items); // optimistic
    // 后端对 system 面板（智能体、设置）是「只要出现就整体 400」，
    // 所以这里必须把它们排除掉，否则整次保存都会失败
    const payload = items
      .filter((p) => ((p.category as string) ?? (p.isBuiltin ? 'system' : 'builtin')) !== 'system')
      .map((p) => ({
        panelId: p.id,
        visible: p.visible,
        groupName: p.groupName || '',
        sortOrder: p.sortOrder,
        customIcon: p.icon,
      }));
    const resp = await fetch(`${MAIN_URL}/api/sidebar`, {
      method: 'PUT',
      headers: { 'Authorization': `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ items: payload }),
    });
    if (!resp.ok) {
      // 保存失败就重新拉一次，避免界面显示成"已保存"但实际没落库
      const detail = await resp.text().catch(() => '');
      console.error('[sidebar] 保存失败', resp.status, detail.slice(0, 200));
      void load();
    }
  }, [token, load]);

  const reset = useCallback(async () => {
    if (!token) return;
    await fetch(`${MAIN_URL}/api/sidebar`, {
      method: 'DELETE',
      headers: { 'Authorization': `Bearer ${token}` },
    });
    await load();
  }, [token, load]);

  return { panels, loading, loaded: !!token && loadedToken === token, save, reset, reload: load };
}
