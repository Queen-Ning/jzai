'use client';

import { useI18n } from '@/i18n';
import { useAppEntries, appEntryPanelTitle, appDisplayName, appEntryDescription, appReadonlyHint } from '@/hooks/useAppEntries';
import PanelIcon from '@/components/PanelIcon';

interface AppsPanelProps {
  active?: string;
  onNavigate: (id: string) => void;
}

/** 「应用」面板：已装 APP 按分组样式列出（组标题下横线、无边框、标题无底色），入口按钮打开对应面板 */
export default function AppsPanel({ active, onNavigate }: AppsPanelProps) {
  const { locale } = useI18n();
  const { apps } = useAppEntries();

  return (
    <div className="h-full overflow-y-auto p-6">
      {apps.length === 0 ? (
        <div className="px-3 py-2 text-xs text-gray-400">暂无可用的应用</div>
      ) : (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-10 gap-y-6">
          {/* 最多三列，屏幕变窄时自适应减少列数；组内功能入口自动换行 */}
          {apps.map(app => {
            const readonlyHint = appReadonlyHint(app);
            return (
              <div key={app.appId} className="min-w-0">
                {/* 组标题（浅灰底、下横线分隔，无边框）；MC12：授权只读期内显示「只读」标记 */}
                <div className="flex items-baseline gap-2 px-2.5 py-2 mb-2 bg-gray-50 rounded border-b border-gray-200" title={app.appId}>
                  <span className="text-sm font-semibold text-indigo-600 truncate">{appDisplayName(app.name, app.appId)}</span>
                  <span className="text-xs text-gray-400 shrink-0">v{app.version}</span>
                  {readonlyHint && (
                    <span className="text-[10px] text-amber-700 bg-amber-50 border border-amber-200 rounded px-1 shrink-0" title={readonlyHint}>只读</span>
                  )}
                </div>
                {/* 功能入口（一个 APP 可多个） */}
                <div className="flex flex-wrap gap-1">
                  {app.entryPanels.map(panel => (
                    <button
                      key={`${app.appId}-${panel.id}`}
                      onClick={() => onNavigate(panel.id)}
                      className={`flex items-center gap-1.5 px-2 py-1.5 rounded-md text-sm hover:bg-gray-100 transition-all ${
                        active === panel.id ? 'text-indigo-600 bg-gray-100' : 'text-gray-600'
                      }`}
                      title={appEntryDescription(app, locale)}
                    >
                      <span className="shrink-0"><PanelIcon icon={panel.icon || '📦'} size={16} /></span>
                      <span className="truncate max-w-[140px]">{appEntryPanelTitle(panel, locale)}</span>
                    </button>
                  ))}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
