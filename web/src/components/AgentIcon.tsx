'use client';

/**
 * 智能体图标的统一渲染。
 *
 * 背景：agent 的 icon 字段历史上是 emoji（🔗📊⚡📖…），各平台/各系统下
 * 字形、色彩、尺寸都不受控，和侧栏的线稿图标混在一起很跳。
 * 这里做四态收敛：
 *   1. `kubai:<name>` / `lib:<id>` → 走统一 Icon（平台图标选择器新值）
 *   2. `img:` 开头 → 渲染图片（允许管理员上传自定义图标）
 *   3. emoji 或 id 能映射到线稿 → 渲染 Kubai 线稿（统一粗细与尺寸）
 *   4. 都没命中 → 兜底 bot，保证不出现空白
 *
 * 新增智能体时优先用 id 关键词命中，其次认 emoji；两者都没有也不会难看。
 */
import type { ComponentType } from 'react';
import { Icon as UiIcon } from '@/components/ui/Icon';
import Link2 from 'kubai-icons-react/line/icons/link-2';
import ChartLine from 'kubai-icons-react/line/icons/chart-line';
import Zap from 'kubai-icons-react/line/icons/zap';
import BookOpen from 'kubai-icons-react/line/icons/book-open';
import MessagesSquare from 'kubai-icons-react/line/icons/messages-square';
import Coins from 'kubai-icons-react/line/icons/coins';
import Wand from 'kubai-icons-react/line/icons/wand';
import Sparkles from 'kubai-icons-react/line/icons/sparkles';
import Bot from 'kubai-icons-react/line/icons/bot';
import Library from 'kubai-icons-react/line/icons/library';
import Wrench from 'kubai-icons-react/line/icons/wrench';
import Brain from 'kubai-icons-react/line/icons/brain';
import Calculator from 'kubai-icons-react/line/icons/calculator';
import CircuitBoard from 'kubai-icons-react/line/icons/circuit-board';
import Car from 'kubai-icons-react/line/icons/car';
import Route from 'kubai-icons-react/line/icons/route';
import Ruler from 'kubai-icons-react/line/icons/ruler';
import Umbrella from 'kubai-icons-react/line/icons/umbrella';
import CalendarDays from 'kubai-icons-react/line/icons/calendar-days';
import Factory from 'kubai-icons-react/line/icons/factory';

import { JzCoworker } from '@/components/kubaiIcons';

type Glyph = ComponentType<{
  size?: number;
  color?: string;
  strokeWidth?: number;
  className?: string;
  trigger?: 'hover' | 'parent' | 'none';
}>;

export interface AgentLike {
  id?: string;
  name?: string;
  icon?: string | null;
}

/** emoji → 线稿 */
const BY_EMOJI: Record<string, Glyph> = {
  '🔗': Link2, '🔌': Link2, '⛓': Link2,
  '📊': ChartLine, '📈': ChartLine, '📉': ChartLine,
  '⚡': Zap, '⚙': Wrench, '🔧': Wrench, '🛠': Wrench, '🛠️': Wrench,
  '📖': BookOpen, '📕': BookOpen, '📗': BookOpen, '📘': BookOpen,
  '📚': Library,
  '💬': MessagesSquare, '🗨': MessagesSquare, '🗨️': MessagesSquare,
  '💰': Coins, '💵': Coins, '🪙': Coins,
  '🧙': Wand, '🪄': Wand, '✨': Sparkles, '🔮': Sparkles,
  '🤖': Bot, '🧠': Brain, '🧮': Calculator, '🖥': CircuitBoard, '🖥️': CircuitBoard,
  '🤝': JzCoworker as unknown as Glyph,
  // 补充：排程 / 图纸 / 报价 / 日期类智能体常用的 emoji
  '🚗': Car, '🚙': Car, '🚚': Car, '🛻': Car,
  '🛣': Route, '🗺': Route, '🗺️': Route,
  '📐': Ruler, '📏': Ruler, '📑': Ruler,
  '☂': Umbrella, '☂️': Umbrella, '🌂': Umbrella,
  '📅': CalendarDays, '🗓': CalendarDays, '🗓️': CalendarDays, '⏱': CalendarDays, '⏰': CalendarDays,
  '🏭': Factory, '🏗': Factory, '🏗️': Factory,
  '🌌': Sparkles, '🌠': Sparkles, '⭐': Sparkles, '🌟': Sparkles,
  '🎯': CircuitBoard, '🔍': CircuitBoard, '📝': BookOpen,
};

/** id / name 关键词 → 线稿（顺序即优先级） */
const BY_KEYWORD: Array<[string, Glyph]> = [
  ['connector', Link2], ['link', Link2], ['integrat', Link2],
  ['data', ChartLine], ['dashboard', ChartLine], ['report', ChartLine], ['metric', ChartLine],
  ['skill', Zap], ['tool', Wrench], ['plugin', Wrench],
  ['wiki', BookOpen], ['knowledge', BookOpen], ['book', BookOpen], ['doc', BookOpen],
  ['qa', MessagesSquare], ['chat', MessagesSquare], ['assistant', MessagesSquare],
  ['quote', Coins], ['price', Coins], ['cost', Coins], ['finance', Coins],
  ['main', Sparkles], ['core', Sparkles], ['default', Sparkles],
];

function pick(agent?: AgentLike | null): Glyph | 'img' | 'emoji' | null {
  const raw = (agent?.icon ?? '').trim();

  // 1. 自定义图片
  if (raw.startsWith('img:')) return 'img';

  // 2. emoji 精确命中
  if (raw && BY_EMOJI[raw]) return BY_EMOJI[raw];

  // 2.5 其余 emoji（emoji 页签选的）原样显示 emoji，不要兜底成 bot
  if (raw) {
    try {
      if (/\p{Extended_Pictographic}/u.test(raw)) return 'emoji';
    } catch {}
  }

  // 3. id / name 关键词
  const hay = `${agent?.id ?? ''} ${agent?.name ?? ''}`.toLowerCase();
  for (const [kw, glyph] of BY_KEYWORD) {
    if (hay.includes(kw)) return glyph;
  }

  // 4. 兜底
  return raw ? Bot : Bot;
}

export interface AgentIconProps {
  agent?: AgentLike | null;
  /** 视觉尺寸，默认与正文行高匹配 */
  size?: number;
  className?: string;
  color?: string;
}

/** 统一入口：任何需要显示智能体图标的地方都用它 */
export function AgentIcon({ agent, size = 16, className, color }: AgentIconProps) {
  const raw = (agent?.icon ?? '').trim();

  // 平台图标选择器的值：kubai:<name> / lib:<id>
  if (raw.startsWith('kubai:') || raw.startsWith('lib:')) {
    return (
      <UiIcon
        name={raw.startsWith('kubai:') ? raw.slice(6) : raw}
        size={size}
        color={color}
        strokeWidth={1.4}
        trigger="none"
        className={`shrink-0 ${className ?? ''}`}
      />
    );
  }

  const glyph = pick(agent);

  if (glyph === 'emoji') {
    return (
      <span
        className={`inline-flex items-center justify-center leading-none shrink-0 ${className ?? ''}`}
        style={{ fontSize: size }}
      >
        {raw}
      </span>
    );
  }

  if (glyph === 'img') {
    const src = (agent?.icon ?? '').slice(4);
    return (
      // 用户上传的图标可能是任意比例，用 object-contain 防止拉伸
      <img
        src={src}
        alt=""
        width={size}
        height={size}
        className={`rounded-[3px] object-contain shrink-0 ${className ?? ''}`}
      />
    );
  }

  const Icon = glyph ?? Bot;
  return (
    <Icon
      size={size}
      color={color}
      strokeWidth={1.4}
      trigger="none"
      className={`shrink-0 ${className ?? ''}`}
    />
  );
}

/** 只想知道该用哪个线稿名（调试或需要字符串时用） */
export function agentIconKind(agent?: AgentLike | null): 'img' | 'line' {
  return pick(agent) === 'img' ? 'img' : 'line';
}
