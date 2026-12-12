'use client';

/**
 * 系统运行状态卡（系统通用 → 系统配置，仅系统管理员可见）。
 *
 * 说明：该组件原实现未随仓库提交，且代码库、文案字典里都没有它展示内容的线索
 * （已确认：无 temporal.io 依赖、i18n 无相关 key、调用处只写 `{isSysAdmin && <TemporalStatusCard />}`）。
 * 因此这里按「系统运行状态」的中性语义实现：展示当前时间/时区、页面运行时长，
 * 以及后端连通性。它只依赖已存在的接口，不会引入新的后端依赖。
 *
 * 如果之后拿到原文件，直接替换本文件即可，调用方无需改动。
 */
import { useEffect, useState } from 'react';
import { Icon } from '@/components/ui/Icon';
import { getMainUrl } from '@/lib/env';

const MAIN_URL = getMainUrl();

function pad(n: number) {
  return String(n).padStart(2, '0');
}

function fmtTime(d: Date) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function fmtDuration(ms: number) {
  const s = Math.floor(ms / 1000);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  if (h > 0) return `${h} 小时 ${m} 分`;
  if (m > 0) return `${m} 分 ${s % 60} 秒`;
  return `${s} 秒`;
}

export default function TemporalStatusCard() {
  const [now, setNow] = useState(() => new Date());
  const [since] = useState(() => Date.now());
  const [online, setOnline] = useState<boolean | null>(null);

  // 每秒走时
  useEffect(() => {
    const t = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(t);
  }, []);

  // 后端连通性：每 30 秒探测一次更新状态（借 update/status 这类公开接口）
  useEffect(() => {
    let alive = true;
    const probe = async () => {
      try {
        const r = await fetch(`${MAIN_URL}/api/setup/health`, { method: 'GET' });
        if (alive) setOnline(r.ok);
      } catch {
        if (alive) setOnline(false);
      }
    };
    probe();
    const t = window.setInterval(probe, 30000);
    return () => { alive = false; window.clearInterval(t); };
  }, []);

  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || '未知';

  return (
    <div className="border border-gray-200 rounded-lg p-4">
      <div className="flex items-center gap-1.5 mb-3">
        <Icon name="circle-help" size={15} className="text-gray-500" />
        <h3 className="text-sm font-semibold">运行状态</h3>
        {online !== null && (
          <span
            className={`ml-1 inline-flex items-center gap-1 text-[10px] px-1.5 py-0.5 rounded-full ${
              online ? 'bg-green-50 text-green-600' : 'bg-red-50 text-red-500'
            }`}
          >
            <span className={`w-1.5 h-1.5 rounded-full ${online ? 'bg-green-500' : 'bg-red-500'}`} />
            {online ? '后端正常' : '后端无响应'}
          </span>
        )}
      </div>

      <dl className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 gap-y-1.5 text-xs">
        <div className="flex justify-between border-b border-gray-50 py-1">
          <dt className="text-gray-400">当前时间</dt>
          <dd className="text-gray-700 tabular-nums">{fmtTime(now)}</dd>
        </div>
        <div className="flex justify-between border-b border-gray-50 py-1">
          <dt className="text-gray-400">时区</dt>
          <dd className="text-gray-700">{tz}</dd>
        </div>
        <div className="flex justify-between border-b border-gray-50 py-1">
          <dt className="text-gray-400">页面运行时长</dt>
          <dd className="text-gray-700 tabular-nums">{fmtDuration(now.getTime() - since)}</dd>
        </div>
        <div className="flex justify-between border-b border-gray-50 py-1">
          <dt className="text-gray-400">接口地址</dt>
          <dd className="text-gray-700 font-mono text-[11px] truncate max-w-[180px]" title={MAIN_URL}>
            {MAIN_URL || '同源'}
          </dd>
        </div>
      </dl>

      <p className="text-[10px] text-gray-300 mt-2">
        此卡片为占位实现，原模块未随仓库提交，内容以实际需求为准。
      </p>
    </div>
  );
}
