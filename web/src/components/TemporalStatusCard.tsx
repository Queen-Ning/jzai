'use client';

import { useCallback, useEffect, useState } from 'react';
import { useAuth } from '@/hooks/useAuth';
import { getMainUrl } from '@/lib/env';

const MAIN_URL = getMainUrl();

interface TemporalHealth {
  enabled: boolean;
  address: string;
  reachable: boolean | null;
  latencyMs?: number;
  error?: string;
  checkedAt: string;
}

/**
 * Temporal 平台组件状态（MC13，管理员）：是否启用、地址、TCP 可达性。
 * 数据来自 GET /api/system/temporal/health；企业套件的流程与事件投递依赖它。
 */
export default function TemporalStatusCard() {
  const { token } = useAuth();
  const [health, setHealth] = useState<TemporalHealth | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const fetchHealth = useCallback(async (): Promise<{ health?: TemporalHealth; error?: string }> => {
    if (!token) return {};
    try {
      const resp = await fetch(`${MAIN_URL}/api/system/temporal/health`, { headers: { Authorization: `Bearer ${token}` } });
      if (!resp.ok) return { error: `HTTP ${resp.status}` };
      return { health: await resp.json() };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [token]);

  const apply = (r: { health?: TemporalHealth; error?: string }) => {
    setError(r.error ?? '');
    if (r.health) setHealth(r.health);
  };

  useEffect(() => {
    let alive = true;
    void fetchHealth().then(r => { if (alive) apply(r); });
    return () => { alive = false; };
  }, [fetchHealth]);

  const load = async () => {
    setLoading(true);
    apply(await fetchHealth());
    setLoading(false);
  };

  let badge = <span className="text-gray-400">检查中…</span>;
  if (error) badge = <span className="text-red-500">查询失败：{error}</span>;
  else if (health && !health.enabled) badge = <span className="text-gray-500">未启用</span>;
  else if (health && health.reachable) badge = <span className="text-green-600">可达{health.latencyMs !== undefined ? `（${health.latencyMs}ms）` : ''}</span>;
  else if (health) badge = <span className="text-red-500">不可达{health.error ? `：${health.error}` : ''}</span>;

  return (
    <div className="border border-gray-200 rounded-lg p-4" data-testid="temporal-status">
      <div className="flex items-center justify-between mb-1">
        <h3 className="text-sm font-semibold">平台组件 · Temporal</h3>
        <button onClick={() => void load()} disabled={loading}
          className="text-xs text-indigo-600 hover:text-indigo-700 disabled:text-gray-300">{loading ? '检查中…' : '重新检查'}</button>
      </div>
      <p className="text-xs text-gray-400 mb-3">企业套件的流程、事件投递与定时任务由 Temporal 执行；不使用企业套件时可不启用。</p>
      <div className="text-sm space-y-1">
        <div>状态：{badge}</div>
        {health && <div className="text-xs text-gray-500">地址：<code>{health.address}</code></div>}
        {health && !health.enabled && (
          <div className="text-xs text-gray-400">
            启用方法：Docker 部署在 .env 中设置 <code>COMPOSE_PROFILES=temporal</code> 与 <code>TEMPORAL_ENABLED=true</code> 后执行
            <code> docker compose up -d</code>；原生部署重跑安装脚本并选择启用 Temporal。详见《构建发布升级手册》。
          </div>
        )}
      </div>
    </div>
  );
}
