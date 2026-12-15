'use client';

import { useState, useRef, useEffect, useCallback } from 'react';
import { useI18n } from '@/i18n';
import type { SidebarPanel } from '@/hooks/useSidebar';
import PanelIcon from '@/components/PanelIcon';
import MoreHorizontal from 'kubai-icons-react/line/icons/more-horizontal';

interface SidebarProps {
  active: string;
  onNavigate: (id: string) => void;
  panels: SidebarPanel[];
  onCustomize?: () => void;
}

export default function Sidebar({ active, onNavigate, panels, onCustomize }: SidebarProps) {
  const { t, locale } = useI18n();
  const [openGroup, setOpenGroup] = useState<string | null>(null);
  const [popoverPos, setPopoverPos] = useState<{ top: number; left: number }>({ top: 0, left: 0 });
  const popoverRef = useRef<HTMLDivElement>(null);

  // 图标选择器「从 应用 中载入更多图标」→ 打开应用面板
  useEffect(() => {
    const onOpenApps = () => {
      setOpenGroup(null);
      onNavigate('apps');
    };
    window.addEventListener('jianzhi:open-apps', onOpenApps);
    return () => window.removeEventListener('jianzhi:open-apps', onOpenApps);
  }, [onNavigate]);

  const handleGroupClick = useCallback((groupName: string, e: React.MouseEvent) => {
    if (openGroup === groupName) { setOpenGroup(null); return; }
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    setPopoverPos({ top: rect.top, left: rect.right + 4 });
    setOpenGroup(groupName);
  }, [openGroup]);

  // Close popover on outside click
  useEffect(() => {
    if (!openGroup) return;
    const handler = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setOpenGroup(null);
      }
    };
    document.addEventListener('mousedown', handler);
    return () => document.removeEventListener('mousedown', handler);
  }, [openGroup]);

  const visiblePanels = panels.filter(p => p.visible && p.id !== 'cfg');
  const cfgPanel = panels.find(p => p.id === 'cfg');
  const appsPanel = visiblePanels.find(p => p.id === 'apps');

  // Split into groups and ungrouped (apps is rendered separately, opens the Apps panel)
  const groups: { name: string; items: SidebarPanel[] }[] = [];
  const ungrouped: SidebarPanel[] = [];

  for (const p of visiblePanels) {
    if (p.id === 'apps') continue;
    // APP 面板只允许从「应用」面板进入，不占用一级导航位（数据仍保留在 panels 中供 agentId 查找与自定义弹窗卸载）
    if (p.sourceAppId) continue;
    if (p.groupName) {
      let g = groups.find(g => g.name === p.groupName);
      if (!g) { g = { name: p.groupName, items: [] }; groups.push(g); }
      g.items.push(p);
    } else {
      ungrouped.push(p);
    }
  }

  const btnClass = (isActive: boolean) =>
    `flex flex-col items-center gap-0.5 py-2.5 rounded-lg text-[10px] transition-all w-full ${
      isActive
        ? 'bg-[var(--jz-active-bg,#eef2ff)] text-[var(--jz-active-fg,#4f46e5)] font-medium'
        : 'text-gray-700 hover:bg-gray-100 hover:text-gray-900'
    }`;

  /** Three-tier name resolution: platform i18n key → nameI18n[locale] → panel.name */
  const panelName = (p: SidebarPanel) => {
    const key = `nav.panel.${p.id}`;
    const translated = t(key);
    if (translated !== key) return translated;
    if (p.nameI18n) {
      const lang = locale.startsWith('zh') ? 'zh' : 'en';
      return p.nameI18n[lang] ?? p.nameI18n['zh'] ?? p.nameI18n['en'] ?? p.name;
    }
    return p.name;
  };

  const renderButton = (item: SidebarPanel) => (
    <button key={item.id} data-kubai-trigger onClick={() => { onNavigate(item.id); setOpenGroup(null); }} className={btnClass(active === item.id)}>
      <span className="text-xl leading-none"><PanelIcon icon={item.icon} active={active === item.id} /></span>
      {panelName(item)}
    </button>
  );

  const groupHasActive = (g: { items: SidebarPanel[] }) => g.items.some(p => active === p.id);

  return (
    <div className="w-[54px] bg-white border-r border-gray-200 flex flex-col shrink-0 select-none relative z-40">
      {/* Logo → 关闭全部面板，回全屏对话页 */}
      <div className="py-3 flex justify-center border-b border-gray-200 cursor-pointer" onClick={() => onNavigate('chat')}>
        <img src="/logo.png" alt={t('nav.brand')} className="jz-brand-logo w-9 h-9 object-contain" />
      </div>

      <nav className="flex-1 flex flex-col gap-1 p-1.5 pt-3 overflow-y-auto">
        {/* Chat — always first（关闭全部面板、回全屏对话页） */}
        <button data-kubai-trigger onClick={() => onNavigate('chat')} className={btnClass(active === 'chat')}>
          <span className="text-xl leading-none"><PanelIcon icon="img:/icons/chat.svg" active={active === 'chat'} /></span>
          {t('nav.chat')}
        </button>

        {/* Groups — rendered as a single icon button with popover */}
        {groups.map(g => (
          <div key={g.name}>
            <button
              data-kubai-trigger
              onClick={(e) => handleGroupClick(g.name, e)}
              className={btnClass(groupHasActive(g) || openGroup === g.name)}
            >
              <span className="relative text-xl leading-none">
                <PanelIcon icon={g.items[0].icon} active={groupHasActive(g)} />
                <span className="absolute -bottom-0.5 -right-1.5 text-[7px] bg-gray-400 text-white rounded-sm px-0.5 leading-tight">
                  {g.items.length}
                </span>
              </span>
              {g.name}
            </button>
          </div>
        ))}

        {/* Group popover — fixed position, rendered outside nav flow */}
        {openGroup && (() => {
          const g = groups.find(g => g.name === openGroup);
          if (!g) return null;
          return (
            <div ref={popoverRef} className="jz-pop-in fixed bg-white border border-gray-200 rounded-lg shadow-lg py-1 z-50 min-w-[120px]"
              style={{ top: popoverPos.top, left: popoverPos.left }}>
              <div className="text-[10px] text-gray-400 px-3 py-1">{g.name}</div>
              {g.items.map(item => (
                <button
                  key={item.id}
                  onClick={() => { onNavigate(item.id); setOpenGroup(null); }}
                  className={`w-full text-left px-3 py-2 flex items-center gap-2 text-sm hover:bg-gray-50 ${
                    active === item.id ? 'text-indigo-600 bg-indigo-50' : 'text-gray-600'
                  }`}
                >
                  <span><PanelIcon icon={item.icon} size={16} active={active === item.id} /></span>
                  {panelName(item)}
                </button>
              ))}
            </div>
          );
        })()}

        {/* Ungrouped panels */}
        {ungrouped.map(renderButton)}

        {/* Apps — 打开「应用」面板（APP 入口在面板内按分组列出） */}
        {appsPanel && renderButton(appsPanel)}

        <div className="flex-1" />

        {/* Settings — always at bottom */}
        {cfgPanel && renderButton(cfgPanel)}

        {/* Customize button */}
        {onCustomize && (
          <button onClick={onCustomize} className="flex flex-col items-center gap-0.5 py-2 rounded-lg text-[10px] text-gray-600 hover:bg-gray-100 hover:text-gray-900 transition-all" title={t('nav.customizeSidebar')}>
            <span className="leading-none"><MoreHorizontal size={14} color="currentColor" strokeWidth={1.8} trigger="none" /></span>
          </button>
        )}
      </nav>
    </div>
  );
}
