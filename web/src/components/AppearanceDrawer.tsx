'use client';

/**
 * 外观设置抽屉：从右侧滑出，内容复用 AppearanceSettingsPanel。
 *
 * 入口在顶栏头像旁（调色板图标），方便随手调；设置页里的「外观」tab 仍然保留，
 * 两处指向同一份配置（都走 localStorage 的 jz_icon_settings + jz_theme_color）。
 */
import { useEffect } from 'react';
import { Icon } from '@/components/ui/Icon';
import AppearanceSettingsPanel from '@/components/AppearanceSettingsPanel';

export interface AppearanceDrawerProps {
  open: boolean;
  onClose: () => void;
}

export default function AppearanceDrawer({ open, onClose }: AppearanceDrawerProps) {
  // Esc 关闭
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  return (
    <div className={`fixed inset-0 z-[60] ${open ? '' : 'pointer-events-none'}`}>
      {/* 遮罩：淡入淡出 */}
      <div
        className={`absolute inset-0 bg-black/20 transition-opacity duration-300 ${open ? 'opacity-100' : 'opacity-0'}`}
        onClick={onClose}
      />

      {/* 抽屉：从右侧滑出 */}
      <div
        className={`absolute right-0 top-0 bottom-0 w-[420px] max-w-[92vw] bg-white shadow-2xl flex flex-col transition-transform duration-300 ease-out ${
          open ? 'translate-x-0' : 'translate-x-full'
        }`}
      >
        <div className="h-12 px-4 flex items-center justify-between border-b border-gray-200 shrink-0">
          <div className="flex items-center gap-2">
            <Icon name="palette" size={16} className="text-gray-500" />
            <span className="text-sm font-semibold text-gray-800">外观</span>
          </div>
          <button
            onClick={onClose}
            className="w-7 h-7 rounded-md text-gray-400 hover:text-gray-600 hover:bg-gray-100 inline-flex items-center justify-center"
            aria-label="关闭"
          >
            <Icon name="x" size={15} />
          </button>
        </div>

        {/* 面板自己管滚动与底部按钮，这里只给高度 */}
        <div className="flex-1 min-h-0">
          <AppearanceSettingsPanel onClose={onClose} />
        </div>
      </div>
    </div>
  );
}
