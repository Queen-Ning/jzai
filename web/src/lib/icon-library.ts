'use client';

/**
 * 平台图标库客户端存储。
 *
 * 两层：内置图标（icon-registry 静态注册的 40 个，值 `kubai:<name>`）
 *       + 载入图标（从应用图标包载入，存平台表 jz_icon_library，值 `lib:<id>`）。
 * 载入的图标内容固化在平台自己的表里，卸载来源应用不影响已选图标；
 * 只有手动移除才会消失。移除后引用处由 LibIcon 回落系统默认图标。
 *
 * 预留：接口返回 global + 当前用户私有（scope='user'），后续开启私有配置无需改前端。
 */
import { useEffect, useState } from 'react';

export interface IconLibItem {
  id: string;
  name: string;
  zhName?: string | null;
  style: string;
  sourceAppId?: string | null;
  sourceAppName?: string | null;
  viewBox: string;
  svg: string;
  scope?: string;
  ownerUserId?: string | null;
  createdAt?: string;
}

export interface IconPackStyle {
  key: string;
  label?: { zh?: string; en?: string };
  index: string;
  sprite?: string;
  spritePattern?: string;
  viewBox?: string;
}

export interface IconPackApp {
  appId: string;
  shortName: string;
  name?: { zh?: string; en?: string } | string;
  version?: string;
  iconPack: { name?: { zh?: string; en?: string }; styles: IconPackStyle[] };
  assetsBase: string;
}

export interface PackIndexEntry {
  n: string;
  z?: string;
  k?: string;
  g?: string;
  c?: number;
}

interface State {
  items: IconLibItem[];
  byId: Record<string, IconLibItem>;
  loaded: boolean;
  loading: boolean;
}

let state: State = { items: [], byId: {}, loaded: false, loading: false };
const listeners = new Set<() => void>();

function emit(next: State) {
  state = next;
  listeners.forEach((fn) => {
    try { fn(); } catch {}
  });
}

function authHeaders(json = false): HeadersInit {
  const h: Record<string, string> = {};
  if (json) h['Content-Type'] = 'application/json';
  try {
    const token = typeof window !== 'undefined' ? localStorage.getItem('jz_token') : null;
    if (token) h.Authorization = `Bearer ${token}`;
  } catch {}
  return h;
}

async function errorText(resp: Response): Promise<string> {
  try {
    const t = await resp.text();
    try {
      const j = JSON.parse(t);
      if (j?.message) return Array.isArray(j.message) ? j.message.join('；') : String(j.message);
    } catch {}
    return t.slice(0, 120) || `HTTP ${resp.status}`;
  } catch {
    return `HTTP ${resp.status}`;
  }
}

export async function loadIconLibrary(force = false): Promise<IconLibItem[]> {
  if (typeof window === 'undefined') return state.items;
  if (state.loading || (state.loaded && !force)) return state.items;
  emit({ ...state, loading: true });
  try {
    const resp = await fetch('/api/icon-library', { headers: authHeaders() });
    if (!resp.ok) throw new Error(await errorText(resp));
    const data = await resp.json();
    const items: IconLibItem[] = Array.isArray(data) ? data : [];
    const byId: Record<string, IconLibItem> = {};
    for (const it of items) byId[it.id] = it;
    emit({ items, byId, loaded: true, loading: false });
    return items;
  } catch {
    emit({ ...state, loading: false, loaded: true });
    return state.items;
  }
}

export async function fetchIconPacks(): Promise<IconPackApp[]> {
  const resp = await fetch('/api/icon-library/packs', { headers: authHeaders() });
  if (!resp.ok) throw new Error(await errorText(resp));
  const data = await resp.json();
  return Array.isArray(data) ? data : [];
}

export async function importIcons(appId: string, style: string, names: string[]): Promise<{ imported: number; ids: string[] }> {
  const resp = await fetch('/api/icon-library/import', {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify({ appId, style, names }),
  });
  if (!resp.ok) throw new Error(await errorText(resp));
  const data = await resp.json();
  void loadIconLibrary(true);
  return data;
}

/** 当前登录用户是否可管理平台图标库（系统管理员或 cfg:appearance 系统外观授权） */
export function canManageIconLibrary(): boolean {
  try {
    const raw = typeof window !== 'undefined' ? localStorage.getItem('jz_user') : null;
    if (!raw) return false;
    const u = JSON.parse(raw);
    if (u?.role === 'admin') return true;
    const perms: string[] = typeof u?.role === 'object' ? (u.role?.permissions || []) : [];
    return perms.includes('sys:admin') || perms.includes('cfg:appearance');
  } catch {
    return false;
  }
}

export async function deleteIconLibraryItem(id: string): Promise<void> {
  const resp = await fetch(`/api/icon-library/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: authHeaders(),
  });
  if (!resp.ok) throw new Error(await errorText(resp));
  const items = state.items.filter((x) => x.id !== id);
  const byId = { ...state.byId };
  delete byId[id];
  emit({ ...state, items, byId, loaded: true });
}

/** 批量卸载应用来源图标（系统默认图标不可卸载；服务端二次保护） */
export async function batchDeleteIconLibraryItems(
  ids: string[],
): Promise<{ removed: number; removedIds: string[]; skipped: string[] }> {
  const resp = await fetch('/api/icon-library/batch-remove', {
    method: 'POST',
    headers: authHeaders(true),
    body: JSON.stringify({ ids }),
  });
  if (!resp.ok) throw new Error(await errorText(resp));
  const data = await resp.json();
  const removedSet = new Set<string>(Array.isArray(data?.removedIds) ? data.removedIds : []);
  if (removedSet.size) {
    const items = state.items.filter((x) => !removedSet.has(x.id));
    const byId = { ...state.byId };
    removedSet.forEach((id) => { delete byId[id]; });
    emit({ ...state, items, byId, loaded: true });
  }
  return data;
}

function subscribe(fn: () => void): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}

export function useIconLibrary(): State {
  const [snap, setSnap] = useState<State>(state);
  useEffect(() => {
    const read = () => setSnap(state);
    read();
    const unsub = subscribe(read);
    void loadIconLibrary();
    return unsub;
  }, []);
  return snap;
}

export function useIconLibraryItem(id: string | undefined): IconLibItem | undefined {
  const [item, setItem] = useState<IconLibItem | undefined>(() => (id ? state.byId[id] : undefined));
  useEffect(() => {
    const read = () => setItem(id ? state.byId[id] : undefined);
    read();
    const unsub = subscribe(read);
    if (id) void loadIconLibrary();
    return unsub;
  }, [id]);
  return item;
}
