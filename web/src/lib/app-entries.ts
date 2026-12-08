/**
 * 「应用」入口的数据形状与纯函数（MC12，T-P-19）。
 * 数据来自 GET /api/app-entries：后端已按侧栏同一授权规则过滤，按应用与宿主的授权状态隐藏或标记只读，
 * 并把面板按 manifest sortOrder 排好序。PC「应用」浮层与移动「应用」标签共用（useAppEntries）。
 */

export interface AppEntryPanel {
  id: string;
  name?: { zh?: string; en?: string };
  icon?: string;
  entryComponent?: string;
  sortOrder?: number;
  /** P4 移动端声明（manifest panels[].mobile） */
  mobile?: { supported: boolean; entryComponent?: string; layout?: 'full' | 'sheet' };
}

export interface AppEntryLicense {
  state: 'valid' | 'readonly';
  readonlyUntil: string | null;
}

export interface AppEntry {
  appId: string;
  name?: { zh?: string; en?: string } | null;
  version?: string;
  description?: { zh?: string; en?: string } | null;
  /** 只读期内为 readonly；到期且不在只读期的应用后端不返回 */
  license?: AppEntryLicense;
  /** 只读的来源：self 为应用自身授权，host 为宿主（如企业套件）授权 */
  readonlyCause?: 'self' | 'host';
  /** 托管应用的宿主 appId */
  hostAppId?: string;
  entryPanels: AppEntryPanel[];
}

const langOf = (locale: string): 'zh' | 'en' => (locale.startsWith('zh') ? 'zh' : 'en');

export function appEntryPanelTitle(p: AppEntryPanel, locale: string): string {
  const lang = langOf(locale);
  return p.name?.[lang] || p.name?.zh || p.name?.en || p.id;
}

export function appDisplayName(name: AppEntry['name'], appId: string): string {
  return name?.zh || name?.en || appId;
}

export function appEntryDescription(app: AppEntry, locale: string): string | undefined {
  const lang = langOf(locale);
  return app.description?.[lang] || app.description?.zh || app.description?.en || undefined;
}

export function isReadonlyEntry(app: AppEntry): boolean {
  return app.license?.state === 'readonly';
}

function formatDate(iso: string): string | null {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 只读标记的说明文字（悬停提示用）；不在只读期返回 null */
export function appReadonlyHint(app: AppEntry): string | null {
  if (!isReadonlyEntry(app)) return null;
  const who = app.readonlyCause === 'host' ? '宿主应用的授权已到期' : '授权已到期';
  const until = app.license?.readonlyUntil ? formatDate(app.license.readonlyUntil) : null;
  return until ? `${who}，只读至 ${until}，续订后恢复` : `${who}，当前为只读，续订后恢复`;
}
