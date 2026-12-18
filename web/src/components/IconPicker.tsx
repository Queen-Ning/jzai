'use client';

/**
 * 平台通用图标选择器（全站唯一图标选择器）。
 *
 * 三个页签：
 *   - 内置：Kubai 线稿图标，值 `kubai:<name>`（固定 PICKER_ICONS 40 个，全站一致，不做单点定制）；
 *   - emoji：常用 emoji，值就是 emoji 字符本身；
 *   - 已载入：平台图标库（jz_icon_library），值 `lib:<id>`。
 *
 * 本组件只负责选择，不提供移除入口；移除载入图标在应用内或「设置 → 系统外观」里操作。
 *
 * 交互约定（定规）：
 *   - 全站所有选图标入口复用本组件，只传 value / onPick / onClose，不开放预设列表或标题定制；
 *   - 单击只改变「待确认选择」，不关闭弹窗；点「确认」才回调 onPick，取消 / × / 遮罩关闭；
 *   - 选中态用内边框 border，避免 ring 被滚动容器裁切；
 *   - 已载入为空时的入口文案统一为「从 应用 中载入更多图标」，点击打开侧栏应用浮层。
 *
 * 载入的图标内容存在平台表里：卸载来源应用不受影响，只有手动移除才消失；
 * 移除后引用处由 LibIcon / Icon 回落系统默认图标，不会留空。
 */
import { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { Icon } from '@/components/ui/Icon';
import { loadIconLibrary, useIconLibrary } from '@/lib/icon-library';

export const PICKER_ICONS = [
  'chart-line', 'chart-column', 'trending-up', 'link-2', 'zap', 'bot',
  'layout-grid', 'settings', 'folder', 'file-text', 'clipboard-list', 'hash',
  'users', 'brain', 'sparkles', 'wand', 'library', 'book-open',
  'messages-square', 'bell', 'mail', 'globe', 'package', 'shopping-cart',
  'coins', 'factory', 'image', 'share-2', 'download', 'upload',
  'palette', 'paintbrush', 'wrench', 'calculator', 'smartphone', 'history',
  'circle-check', 'lightbulb', 'info', 'search',
];

/** emoji 页签预设：e = emoji 字符，k = 搜索关键字（中/英） */
export const EMOJI_PRESETS: Array<{ e: string; k: string }> = [
  { e: '🤖', k: 'bot 机器人 ai 智能体' },
  { e: '🧠', k: 'brain 大脑 智能' },
  { e: '🧙', k: 'wizard 魔法师' },
  { e: '🔮', k: 'crystal 水晶球 预测' },
  { e: '✨', k: 'sparkles 星光' },
  { e: '⚡', k: 'zap 闪电' },
  { e: '🔥', k: 'fire 火 热门' },
  { e: '⭐', k: 'star 星标' },
  { e: '🌟', k: 'glow 闪耀' },
  { e: '💡', k: 'idea 灯泡 想法' },
  { e: '🎯', k: 'target 目标 靶心' },
  { e: '🚀', k: 'rocket 火箭 发布' },
  { e: '📊', k: 'chart 图表 数据' },
  { e: '📈', k: 'up 上升 增长' },
  { e: '📉', k: 'down 下降 减少' },
  { e: '📋', k: 'list 清单 任务' },
  { e: '📝', k: 'memo 笔记 记录' },
  { e: '📄', k: 'file 文件 文档' },
  { e: '📃', k: 'file 文档 页面' },
  { e: '📑', k: 'file 目录 标签' },
  { e: '📚', k: 'library 书库 知识' },
  { e: '📖', k: 'book 书 手册' },
  { e: '📁', k: 'folder 文件夹' },
  { e: '🗂️', k: 'folder 分类 归档' },
  { e: '🔗', k: 'link 链接 连接' },
  { e: '🔌', k: 'plug 插头 接入' },
  { e: '🛠️', k: 'tools 工具' },
  { e: '🔧', k: 'wrench 扳手 维修' },
  { e: '⚙️', k: 'gear 齿轮 设置' },
  { e: '🧮', k: 'calculator 计算器 测算' },
  { e: '🔍', k: 'search 搜索 查找' },
  { e: '🧩', k: 'puzzle 拼图 集成' },
  { e: '🧪', k: 'test 实验 测试' },
  { e: '🔬', k: 'micro 显微 研究' },
  { e: '📡', k: 'satellite 卫星 信号' },
  { e: '🖥️', k: 'desktop 电脑 终端' },
  { e: '💻', k: 'laptop 笔记本 开发' },
  { e: '📱', k: 'mobile 手机 移动' },
  { e: '⌨️', k: 'keyboard 键盘' },
  { e: '🖨️', k: 'printer 打印' },
  { e: '💰', k: 'coins 金币 费用' },
  { e: '💵', k: 'money 现金 财务' },
  { e: '💳', k: 'card 卡片 支付' },
  { e: '🏦', k: 'bank 银行' },
  { e: '🏭', k: 'factory 工厂 制造' },
  { e: '🏗️', k: 'building 工地 建设' },
  { e: '📦', k: 'package 包裹 物料' },
  { e: '🛒', k: 'cart 购物车 采购' },
  { e: '🛍️', k: 'shopping 购物 订单' },
  { e: '🚚', k: 'truck 货车 物流' },
  { e: '🚗', k: 'car 汽车 运输' },
  { e: '✈️', k: 'plane 飞机 出差' },
  { e: '🌍', k: 'globe 全球 国际' },
  { e: '🗺️', k: 'map 地图' },
  { e: '🏢', k: 'office 公司 组织' },
  { e: '🏠', k: 'home 主页 首页' },
  { e: '💬', k: 'chat 消息 对话' },
  { e: '🗨️', k: 'chat 对话' },
  { e: '📢', k: 'notify 公告 通知' },
  { e: '📣', k: 'megaphone 喇叭 通知' },
  { e: '📨', k: 'mail 邮件 收件' },
  { e: '📧', k: 'mail 邮箱' },
  { e: '📩', k: 'mail 邮件 发送' },
  { e: '📞', k: 'phone 电话' },
  { e: '📅', k: 'calendar 日历 日期' },
  { e: '🗓️', k: 'calendar 日程' },
  { e: '⏰', k: 'alarm 闹钟 提醒' },
  { e: '⏱️', k: 'timer 计时 耗时' },
  { e: '✅', k: 'check 完成 通过' },
  { e: '☑️', k: 'check 勾选' },
  { e: '❌', k: 'cross 失败 取消' },
  { e: '⚠️', k: 'warn 警告' },
  { e: '❗', k: 'important 重要' },
  { e: '❓', k: 'question 疑问' },
  { e: 'ℹ️', k: 'info 信息' },
  { e: '🛡️', k: 'shield 安全 防护' },
  { e: '🔒', k: 'lock 锁定' },
  { e: '🔓', k: 'unlock 解锁' },
  { e: '🔑', k: 'key 密钥 权限' },
  { e: '🥇', k: 'medal 第一' },
  { e: '🏆', k: 'trophy 奖杯 成就' },
  { e: '🎓', k: 'graduation 毕业 培训' },
  { e: '👥', k: 'users 用户 团队' },
  { e: '👤', k: 'user 用户 个人' },
  { e: '👔', k: 'tie 职位 角色' },
  { e: '🤝', k: 'handshake 合作' },
  { e: '✍️', k: 'write 编写 签名' },
  { e: '🎨', k: 'palette 设计 调色' },
  { e: '🖌️', k: 'brush 画笔' },
  { e: '📷', k: 'camera 相机 拍照' },
  { e: '🎵', k: 'music 音乐' },
  { e: '🎬', k: 'movie 影片 视频' },
  { e: '🧰', k: 'toolbox 工具箱' },
  { e: '📌', k: 'pin 置顶 固定' },
  { e: '📎', k: 'clip 附件' },
  { e: '❤️', k: 'heart 喜欢 收藏' },
  { e: '🔔', k: 'bell 铃铛 提醒' },
];

const MAX_CELLS = 240;

type TabKey = 'builtin' | 'emoji' | 'library';

export interface IconPickerProps {
  value?: string | null;
  /** 点「确认」时回调最终选择（kubai:<name> / emoji / lib:<id>） */
  onPick: (icon: string) => void;
  onClose: () => void;
}

function isEmojiValue(v?: string | null): boolean {
  if (!v || v.startsWith('kubai:') || v.startsWith('lib:')) return false;
  try { return /\p{Extended_Pictographic}/u.test(v); } catch { return false; }
}

function DraftPreview({ value }: { value: string }) {
  if (value.startsWith('kubai:')) return <Icon name={value.slice(6)} size={15} trigger="none" />;
  if (value.startsWith('lib:')) return <Icon name={value} size={15} trigger="none" />;
  return <span className="leading-none" style={{ fontSize: 15 }}>{value}</span>;
}

export default function IconPicker({
  value,
  onPick,
  onClose,
}: IconPickerProps) {
  const [tab, setTab] = useState<TabKey>(() => {
    if (value?.startsWith('lib:')) return 'library';
    if (isEmojiValue(value)) return 'emoji';
    return 'builtin';
  });
  const [q, setQ] = useState('');
  const [draft, setDraft] = useState<string | null>(() => (value ? value : null));
  const libItems = useIconLibrary().items;

  useEffect(() => { void loadIconLibrary(true); }, []);

  const kw = q.trim().toLowerCase();
  const builtinList = useMemo(
    () => (kw ? PICKER_ICONS.filter((n) => n.toLowerCase().includes(kw)) : PICKER_ICONS),
    [kw],
  );
  const emojiList = useMemo(
    () => (kw ? EMOJI_PRESETS.filter((it) => it.e.includes(q.trim()) || it.k.toLowerCase().includes(kw)) : EMOJI_PRESETS),
    [kw, q],
  );
  const libraryList = useMemo(
    () => (kw
      ? libItems.filter((it) => it.name.toLowerCase().includes(kw) || (it.zhName || '').toLowerCase().includes(kw) || it.style.toLowerCase().includes(kw))
      : libItems),
    [libItems, kw],
  );

  if (typeof document === 'undefined') return null;

  // 选中态用内描边（border）而非 ring：ring 画在元素外侧，会被网格滚动容器裁掉
  const cellCls = (on: boolean) => 'relative w-9 h-9 rounded-lg flex items-center justify-center border transition-colors ' +
    (on ? 'bg-indigo-50 text-indigo-600 border-indigo-400' : 'border-transparent text-gray-500 hover:bg-gray-100 hover:text-gray-700');

  const currentName = draft?.startsWith('kubai:') ? draft.slice(6) : '';
  const currentLib = draft?.startsWith('lib:') ? draft.slice(4) : '';

  const goApps = () => {
    try { window.dispatchEvent(new CustomEvent('jianzhi:open-apps')); } catch {}
    onClose();
  };

  const confirm = () => {
    if (!draft) return;
    onPick(draft);
  };

  const switchTab = (k: TabKey) => {
    setTab(k);
    setQ('');
  };

  const tabs: Array<{ k: TabKey; label: string }> = [
    { k: 'builtin', label: '内置' },
    { k: 'emoji', label: 'emoji' },
    { k: 'library', label: '已载入' + (libItems.length ? ' ' + libItems.length : '') },
  ];

  const countText =
    tab === 'builtin' ? '共 ' + builtinList.length + ' 个'
      : tab === 'emoji' ? '共 ' + emojiList.length + ' 个'
        : '已载入 ' + libItems.length + ' 个';

  const searchPlaceholder =
    tab === 'builtin' ? '搜索内置图标名，如 search / user / chart'
      : tab === 'emoji' ? '搜索 emoji（中文 / 英文关键字）'
        : '搜索已载入图标（名称 / 中文名 / 风格）';

  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center" onMouseDown={onClose}>
      <div className="absolute inset-0 bg-black/25" />
      <div className="relative bg-white rounded-xl shadow-xl w-[460px] max-w-[94vw] p-4" onMouseDown={(e) => e.stopPropagation()}>
        <div className="flex items-center justify-between mb-2">
          <span className="text-sm font-medium text-gray-800">选择图标</span>
          <div className="flex items-center gap-2">
            <span className="text-xs text-gray-400">{countText}</span>
            <button type="button" onClick={onClose} className="text-gray-400 hover:text-gray-600 leading-none"><Icon name="x" size={14} /></button>
          </div>
        </div>

        <div className="flex items-center gap-1 bg-gray-100 rounded-lg p-0.5 mb-2 w-fit">
          {tabs.map((t) => (
            <button key={t.k} type="button" onClick={() => switchTab(t.k)}
              className={'px-3 py-1 rounded-md text-xs transition-colors ' + (tab === t.k ? 'bg-white text-indigo-600 font-medium shadow-sm' : 'text-gray-500 hover:text-gray-700')}>
              {t.label}
            </button>
          ))}
        </div>

        <input value={q} onChange={(e) => setQ(e.target.value)} autoFocus
          placeholder={searchPlaceholder}
          className="w-full mb-2 px-2.5 py-1.5 text-xs border border-gray-200 rounded-lg focus:outline-none focus:border-indigo-400" />

        {/* 固定 5 行高度（5×36 + 4×6 = 204px），切换页签 / 搜索时弹窗不跳动 */}
        <div className="grid grid-cols-10 gap-1.5 h-[204px] overflow-y-auto content-start">
          {tab === 'builtin' && builtinList.slice(0, MAX_CELLS).map((name) => (
            <button key={name} type="button" title={name}
              onClick={() => setDraft('kubai:' + name)}
              className={cellCls(!!(draft?.startsWith('kubai:') && currentName === name))}>
              <Icon name={name} size={18} trigger="hover" />
            </button>
          ))}

          {tab === 'emoji' && emojiList.slice(0, MAX_CELLS).map((it) => (
            <button key={it.e} type="button" title={it.k}
              onClick={() => setDraft(it.e)}
              className={cellCls(draft === it.e) + ' text-[20px] leading-none'}>
              <span>{it.e}</span>
            </button>
          ))}

          {tab === 'library' && libraryList.slice(0, MAX_CELLS).map((it) => (
            <button key={it.id} type="button"
              title={(it.zhName ? it.zhName + '（' + it.name + '）' : it.name) + ' · ' + it.style}
              onClick={() => setDraft('lib:' + it.id)}
              className={cellCls(currentLib === it.id)}>
              <Icon name={'lib:' + it.id} size={18} trigger="hover" />
            </button>
          ))}

          {tab === 'builtin' && builtinList.length === 0 && (
            <div className="col-span-10 py-8 text-center text-xs text-gray-400">没有匹配的图标</div>
          )}
          {tab === 'emoji' && emojiList.length === 0 && (
            <div className="col-span-10 py-8 text-center text-xs text-gray-400">没有匹配的 emoji</div>
          )}
          {tab === 'library' && libraryList.length === 0 && (
            <div className="col-span-10 py-8 text-center text-xs text-gray-400">
              {libItems.length === 0 ? '还没载入图标' : '没有匹配的图标'}
            </div>
          )}
        </div>

        {/* 入口文案常驻占位：仅「已载入」页签显示，其余页签保留同高以避免弹窗高度跳动 */}
        <div className="mt-2 h-6 flex items-center justify-center">
          <button type="button" onClick={goApps}
            tabIndex={tab === 'library' ? 0 : -1}
            aria-hidden={tab !== 'library'}
            className={'text-xs text-indigo-600 hover:text-indigo-700 hover:underline ' +
              (tab === 'library' ? '' : 'invisible pointer-events-none')}>
            从 应用 中载入更多图标
          </button>
        </div>

        {tab === 'builtin' && builtinList.length > MAX_CELLS && (
          <p className="mt-2 text-gray-400" style={{ fontSize: 10 }}>结果较多，只显示前 {MAX_CELLS} 个，输入关键字可继续缩小范围</p>
        )}

        {/* 底部：当前选择预览 + 取消 / 确认（点确认才提交，不自动关闭） */}
        <div className="mt-3 pt-3 border-t border-gray-100 flex items-center justify-between gap-3">
          <div className="flex items-center gap-2 min-w-0 text-xs text-gray-500">
            {draft ? (
              <>
                <span className="w-6 h-6 rounded-md border border-gray-100 bg-gray-50 flex items-center justify-center shrink-0 overflow-hidden">
                  <DraftPreview value={draft} />
                </span>
                <span className="shrink-0 text-gray-400">已选中</span>
                <span className="truncate text-gray-700">
                  {draft.startsWith('kubai:') ? draft.slice(6) : draft.startsWith('lib:') ? '图标库图标' : draft}
                </span>
              </>
            ) : (
              <span className="text-gray-400">未选择图标</span>
            )}
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button type="button" onClick={onClose}
              className="px-3 py-1.5 text-xs rounded-lg border border-gray-200 text-gray-600 hover:bg-gray-50">
              取消
            </button>
            <button type="button" onClick={confirm} disabled={!draft}
              className="px-4 py-1.5 text-xs rounded-lg text-white font-medium bg-indigo-600 hover:bg-indigo-700 disabled:opacity-40 disabled:cursor-not-allowed">
              确认
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
