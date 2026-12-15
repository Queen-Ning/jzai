'use client';

/**
 * 全站图标注册表
 *
 * 目的：把项目里散落的 emoji（🔗📊🗑…）和字符图标（✕ ✓ ⟳ ▸…）收敛到 Kubai 线稿，
 * 并通过一个统一的 <Icon> 组件渲染，便于整体切换线稿 / 彩色。
 *
 * 两类索引：
 *   - BY_NAME：Kubai 图标名 → 组件（新代码首选，语义明确）
 *   - BY_GLYPH：原符号 → 组件（历史代码批量迁移用，改动最小）
 *
 * 加新图标：从 'kubai-icons-react/line/icons/<name>' 导入并在两处登记即可。
 */
import type { ComponentType } from 'react';

import X from 'kubai-icons-react/line/icons/x';
import Trash from 'kubai-icons-react/line/icons/trash';
import SquarePen from 'kubai-icons-react/line/icons/square-pen';
import Pencil from 'kubai-icons-react/line/icons/pencil';
import RotateCw from 'kubai-icons-react/line/icons/rotate-cw';
import Check from 'kubai-icons-react/line/icons/check';
import ChevronRight from 'kubai-icons-react/line/icons/chevron-right';
import ChevronDown from 'kubai-icons-react/line/icons/chevron-down';
import ChevronUp from 'kubai-icons-react/line/icons/chevron-up';
import ChevronLeft from 'kubai-icons-react/line/icons/chevron-left';
import Settings from 'kubai-icons-react/line/icons/settings';
import Link2 from 'kubai-icons-react/line/icons/link-2';
import Paperclip from 'kubai-icons-react/line/icons/paperclip';
import Search from 'kubai-icons-react/line/icons/search';
import Folder from 'kubai-icons-react/line/icons/folder';
import FolderOpen from 'kubai-icons-react/line/icons/folder-open';
import Sun from 'kubai-icons-react/line/icons/sun';
import Monitor from 'kubai-icons-react/line/icons/monitor';
import Star from 'kubai-icons-react/line/icons/star';
import Heart from 'kubai-icons-react/line/icons/heart';
import Moon from 'kubai-icons-react/line/icons/moon';
import Square from 'kubai-icons-react/line/icons/square';
import PanelRight from 'kubai-icons-react/line/icons/panel-right';
import Maximize from 'kubai-icons-react/line/icons/maximize';
import PanelLeftOpen from 'kubai-icons-react/line/icons/panel-left-open';
import ArrowRight from 'kubai-icons-react/line/icons/arrow-right';
import ArrowLeft from 'kubai-icons-react/line/icons/arrow-left';
import ArrowUp from 'kubai-icons-react/line/icons/arrow-up';
import ArrowDown from 'kubai-icons-react/line/icons/arrow-down';
import CircleCheck from 'kubai-icons-react/line/icons/circle-check';
import CircleX from 'kubai-icons-react/line/icons/circle-x';
import TriangleAlert from 'kubai-icons-react/line/icons/triangle-alert';
import Lightbulb from 'kubai-icons-react/line/icons/lightbulb';
import Users from 'kubai-icons-react/line/icons/users';
import Bot from 'kubai-icons-react/line/icons/bot';
import ChartLine from 'kubai-icons-react/line/icons/chart-line';
import ChartArea from 'kubai-icons-react/line/icons/chart-area';
import ChartBar from 'kubai-icons-react/line/icons/chart-bar';
import TrendingUp from 'kubai-icons-react/line/icons/trending-up';
import TrendingDown from 'kubai-icons-react/line/icons/trending-down';
import Coins from 'kubai-icons-react/line/icons/coins';
import Factory from 'kubai-icons-react/line/icons/factory';
import Package from 'kubai-icons-react/line/icons/package';
import ShoppingCart from 'kubai-icons-react/line/icons/shopping-cart';
import FileText from 'kubai-icons-react/line/icons/file-text';
import ClipboardList from 'kubai-icons-react/line/icons/clipboard-list';
import Hash from 'kubai-icons-react/line/icons/hash';
import ImageIcon from 'kubai-icons-react/line/icons/image';
import Share2 from 'kubai-icons-react/line/icons/share-2';
import Download from 'kubai-icons-react/line/icons/download';
import Upload from 'kubai-icons-react/line/icons/upload';
import MoreHorizontal from 'kubai-icons-react/line/icons/more-horizontal';
import Plus from 'kubai-icons-react/line/icons/plus';
import Send from 'kubai-icons-react/line/icons/send';
import Zap from 'kubai-icons-react/line/icons/zap';
import BookOpen from 'kubai-icons-react/line/icons/book-open';
import MessagesSquare from 'kubai-icons-react/line/icons/messages-square';
import Wand from 'kubai-icons-react/line/icons/wand';
import Sparkles from 'kubai-icons-react/line/icons/sparkles';
import Brain from 'kubai-icons-react/line/icons/brain';
import Calculator from 'kubai-icons-react/line/icons/calculator';
import Library from 'kubai-icons-react/line/icons/library';
import Wrench from 'kubai-icons-react/line/icons/wrench';
import Globe from 'kubai-icons-react/line/icons/globe';
import Mail from 'kubai-icons-react/line/icons/mail';
import Bell from 'kubai-icons-react/line/icons/bell';
import Smartphone from 'kubai-icons-react/line/icons/smartphone';
import History from 'kubai-icons-react/line/icons/history';
import LayoutGrid from 'kubai-icons-react/line/icons/layout-grid';
import CircleHelp from 'kubai-icons-react/line/icons/circle-help';
import Palette from 'kubai-icons-react/line/icons/palette';
import SidebarGlyph from 'kubai-icons-react/line/icons/sidebar';
import Paintbrush from 'kubai-icons-react/line/icons/paintbrush';
import Circle from 'kubai-icons-react/line/icons/circle';
import CircleDot from 'kubai-icons-react/line/icons/circle-dot';
import Loader from 'kubai-icons-react/line/icons/loader';
import Info from 'kubai-icons-react/line/icons/info';

export type IconVariant = 'outline' | 'line-duo' | 'fill' | 'solid-tint';

export type Glyph = ComponentType<{
  size?: number | string;
  color?: string;
  strokeWidth?: number;
  variant?: IconVariant;
  trigger?: 'hover' | 'parent' | 'none';
  className?: string;
  title?: string;
}>;

/** Kubai 图标名 → 组件（新代码用这个） */
export const BY_NAME: Record<string, Glyph> = {
  x: X, trash: Trash, 'square-pen': SquarePen, pencil: Pencil,
  'rotate-cw': RotateCw, 'refresh-cw': RotateCw, check: Check,
  'chevron-right': ChevronRight, 'chevron-down': ChevronDown,
  'chevron-up': ChevronUp, 'chevron-left': ChevronLeft,
  settings: Settings, 'link-2': Link2, paperclip: Paperclip, search: Search,
  folder: Folder, 'folder-open': FolderOpen, sun: Sun, moon: Moon, monitor: Monitor, star: Star, heart: Heart,
  square: Square, 'panel-right': PanelRight, maximize: Maximize,
  'panel-left-open': PanelLeftOpen,
  'arrow-right': ArrowRight, 'arrow-left': ArrowLeft,
  'arrow-up': ArrowUp, 'arrow-down': ArrowDown,
  'circle-check': CircleCheck, 'circle-x': CircleX, 'triangle-alert': TriangleAlert,
  lightbulb: Lightbulb, users: Users, bot: Bot,
  'chart-line': ChartLine, 'chart-area': ChartArea, 'chart-column': ChartBar, 'chart-bar': ChartBar,
  'trending-up': TrendingUp, 'trending-down': TrendingDown,
  coins: Coins, factory: Factory, package: Package, 'shopping-cart': ShoppingCart,
  'file-text': FileText, 'clipboard-list': ClipboardList, hash: Hash, image: ImageIcon,
  'share-2': Share2, download: Download, upload: Upload,
  'more-horizontal': MoreHorizontal, plus: Plus, send: Send,
  zap: Zap, 'book-open': BookOpen, 'messages-square': MessagesSquare,
  wand: Wand, sparkles: Sparkles, brain: Brain, calculator: Calculator,
  library: Library, wrench: Wrench, globe: Globe, mail: Mail, bell: Bell,
  smartphone: Smartphone, history: History, 'layout-grid': LayoutGrid,
  'circle-help': CircleHelp, info: Info, loader: Loader,
  palette: Palette, paintbrush: Paintbrush, sidebar: SidebarGlyph,
  circle: Circle, 'circle-dot': CircleDot,
};

/** 原符号 → 组件（历史代码批量迁移用；键已去掉变体选择符 \uFE0F） */
export const BY_GLYPH: Record<string, Glyph> = {
  // 关闭 / 删除
  '✕': X, '✖': X, '×': X, '🗑': Trash, '🗑️': Trash,
  // 编辑 / 新增
  '✏': SquarePen, '✏️': SquarePen, '✎': Pencil, '＋': Plus, '➕': Plus,
  // 刷新
  '⟳': RotateCw, '🔄': RotateCw,
  // 勾选 / 展开
  '✓': Check, '✔': Check, '▸': ChevronRight, '▶': ChevronRight,
  '▼': ChevronDown, '▾': ChevronDown, '▲': ChevronUp, '▴': ChevronUp, '◂': ChevronLeft, '◀': ChevronLeft,
  // 设置 / 连接 / 附件 / 搜索 / 目录
  '⚙': Settings, '⚙️': Settings, '🔗': Link2, '🔌': Link2,
  '📎': Paperclip, '🔍': Search, '📁': Folder, '📂': FolderOpen,
  // 主题 / 视图
  '☀': Sun, '☀️': Sun, '🌙': Moon, '⬡': Square,
  '◧': PanelRight, '⛶': Maximize, '☰': PanelLeftOpen,
  // 箭头
  '→': ArrowRight, '←': ArrowLeft, '↑': ArrowUp, '↓': ArrowDown,
  '➤': Send, '⬆': Upload, '⬇': Download,
  // 状态
  '✅': CircleCheck, '❌': CircleX, '⚠': TriangleAlert, '⚠️': TriangleAlert,
  '💡': Lightbulb, 'ℹ': Info, '❓': CircleHelp,
  // 实体
  '👥': Users, '🤖': Bot, '🧠': Brain, '🧮': Calculator,
  '⚡': Zap, '📖': BookOpen, '📚': Library, '💬': MessagesSquare,
  '🧙': Wand, '🪄': Wand, '✨': Sparkles, '🔮': Sparkles,
  // 图表与业务
  '📊': ChartLine, '📋': ClipboardList, '📈': TrendingUp, '📉': TrendingDown,
  '💰': Coins, '💵': Coins, '🏭': Factory, '📦': Package, '🛒': ShoppingCart,
  '📄': FileText, '📃': FileText, '🔢': Hash, '🖼': ImageIcon, '🖼️': ImageIcon,
  '🤝': Share2, '🔧': Wrench, '🛠': Wrench, '🛠️': Wrench,
  // 顶栏
  '🌐': Globe, '✉': Mail, '✉️': Mail, '🔔': Bell, '📱': Smartphone,
  '⋯': MoreHorizontal, '…': MoreHorizontal,
  '○': Circle, '◉': CircleDot, '◯': Circle,
};

/** 归一键：按名优先，其次按符号 */
export function resolveGlyph(name?: string | null, glyph?: string | null): Glyph | null {
  if (name && BY_NAME[name]) return BY_NAME[name];
  if (glyph) {
    const g = glyph.replace(/\uFE0F/g, '');
    if (BY_GLYPH[g]) return BY_GLYPH[g];
    if (BY_GLYPH[glyph]) return BY_GLYPH[glyph];
  }
  return null;
}
