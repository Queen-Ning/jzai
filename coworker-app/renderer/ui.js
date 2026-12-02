/**
 * 荐智 CoWorker - 外壳交互
 *
 * 与 renderer.js 的分工：
 *   renderer.js  负责运行时（启动 / 激活 / 通道 / 网关 / 日志），本轮不改
 *   ui.js        只负责外壳（侧栏 / 视图 / 设置中心 / 弹层 / 主题）
 *
 * 两者的连接方式：外壳上的按钮不复制业务逻辑，而是代理点击 renderer.js 绑定的
 * 隐藏入口（#wechatBindEntry / #dingtalkBindEntry / #logToggle），确保业务流程只有一份实现。
 */
(() => {
  const { ipcRenderer } = require('electron');

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  function escapeHtml(value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
    }[ch]));
  }

  const store = {
    get(key, fallback) {
      try {
        const raw = localStorage.getItem('cw.' + key);
        return raw === null ? fallback : JSON.parse(raw);
      } catch (e) {
        return fallback;
      }
    },
    set(key, value) {
      try {
        localStorage.setItem('cw.' + key, JSON.stringify(value));
      } catch (e) {
        /* 存储不可用时静默失败，不影响主流程 */
      }
    }
  };

  /* ==================== 提示条 ==================== */
  let toastTimer = null;
  function toast(message) {
    const el = $('#toast');
    if (!el) return;
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 2000);
  }

  /* ==================== 主题 ==================== */
  const mq = window.matchMedia('(prefers-color-scheme: dark)');
  let themeMode = store.get('theme', 'system');

  function applyTheme(mode, opts) {
    themeMode = mode;
    store.set('theme', mode);
    const dark = mode === 'dark' || (mode === 'system' && mq.matches);
    document.body.classList.toggle('dark', dark);
    $$('.theme').forEach((t) => t.classList.toggle('sel', t.dataset.theme === mode));
    const label = $('#popTheme');
    if (label) label.textContent = mode === 'light' ? '浅色' : mode === 'dark' ? '深色' : '跟随系统';
    // 窗口标题栏跟随外观（Windows 的强调色会把标题栏染色，用覆盖层盖掉）
    try {
      ipcRenderer.invoke('set-native-theme', { mode, dark });
    } catch (e) {
      /* 旧版主进程没有这个通道时忽略 */
    }
    // 控制台内部不认外壳的 body.dark，靠 html.jz-dark 同步
    // （从原生主题反推时不回写，否则会和原生状态打架）
    if (!opts || opts.syncConsole !== false) {
      const gwvTheme = $('#gatewayWebview');
      if (gwvTheme) rewriteConsoleSidebar(gwvTheme);
    }
  }

  mq.addEventListener('change', () => {
    if (themeMode === 'system') applyTheme('system');
  });

  /* ==================== 字体大小 ==================== */
  const FONT_LABEL = { 1: '小', 2: '偏小', 3: '默认', 4: '偏大', 5: '大' };
  const FONT_ZOOM = { 1: 0.9, 2: 0.95, 3: 1, 4: 1.06, 5: 1.12 };

  function applyFont(size) {
    const v = Number(size) || 3;
    store.set('font', v);
    const range = $('#fontRange');
    if (range) range.value = String(v);
    const label = $('#fontVal');
    if (label) label.textContent = FONT_LABEL[v] || '默认';
    const zoom = FONT_ZOOM[v] || 1;
    const views = $('#viewsLayer');
    if (views) views.style.zoom = zoom;
    const inner = $('.spane .inner');
    if (inner) inner.style.zoom = zoom;
    // 侧栏用 font-size 档位而不是 zoom：zoom 会改变宽度参与 flex 计算，布局会错位
    document.body.dataset.font = String(v);
  }

  /* ==================== 侧栏 ==================== */
  /** 折叠/展开控制台侧栏：状态存在外壳，补丁写回 html 侧的 .shell */
  function setSideHidden(hidden) {
    store.set('sideCollapsed', hidden === true);
    // 侧栏已由外壳自绘，折叠就是给 body 加个类，不再往控制台里注入
    document.body.classList.toggle('side-hidden', hidden === true);
    const btn = $('#btnCollapse');
    if (btn) btn.setAttribute('title', hidden ? '展开侧栏' : '折叠侧栏');
  }

  /** 启动阶段锁住侧栏：和原生一样，运行时没起来之前不给打开 */
  function setSideLocked(locked) {
    document.body.classList.toggle('side-locked', locked === true);
    if (locked) {
      document.body.classList.add('side-hidden');
    } else {
      setSideHidden(store.get('sideOpenOnLaunch', true) === false);
    }
    syncTopbarButtons();
  }

  /** 顶栏三个按钮的可用态：启动中全禁，控制台没就绪时搜索/筛选仍禁用 */
  function syncTopbarButtons() {
    const locked = document.body.classList.contains('side-locked');
    const wv = $('#gatewayWebview');
    const ready = consoleReady(wv);
    const bc = $('#btnCollapse');
    if (bc) bc.disabled = locked;
    const bs = $('#btnSearch');
    if (bs) bs.disabled = locked || !ready;
    const bf = $('#btnFilter');
    if (bf) bf.disabled = locked || !ready;
  }

  /** 控制台真正显示出来（#webviewContainer 拿到 show）才算启动完成 */
  function watchBootDone() {
    const box = $('#webviewContainer');
    if (!box) {
      setSideLocked(false);
      return;
    }
    const done = () => {
      if (!box.classList.contains('show')) return;
      try { obs.disconnect(); } catch (e) { /* ignore */ }
      setSideLocked(false);
    };
    const obs = new MutationObserver(done);
    obs.observe(box, { attributes: true, attributeFilter: ['class'] });
    done();
  }

  /* ==================== 视图切换 ==================== */
  const VIEW_TITLE = { overview: '概览', skills: '技能' };
  let currentView = 'overview';

  const fmtTime = (ts) => {
    if (!ts) return '';
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return '';
    const pad = (n) => String(n).padStart(2, '0');
    const now = new Date();
    if (d.toDateString() === now.toDateString()) return `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return '昨天';
    return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  };

  /* ---------------- 数据页 ----------------
     所有页面走网关同一套 RPC，只读展示；写操作一律跳控制台对应页，
     不复制 OpenClaw 的配置逻辑，避免两套实现打架。
  ------------------------------------------ */
  const PAGE_DEFS = {
    cron: {
      title: '定时任务',
      sub: '按计划自动执行，也可以随时手动触发',
      async load() {
        const [list, status] = await Promise.all([
          gwRequestRetry('cron.list', { limit: 50 }),
          gwRequestRetry('cron.status', {}).catch(() => null)
        ]);
        const jobs = (list && list.jobs) || [];
        return {
          kind: 'cron',
          jobs,
          scheduler: !!(status && status.enabled)
        };
      }
    },
    skills: {
      title: '技能',
      sub: 'AI 员工可调用的能力包，开启后可在对话中直接使用',
      async load() {
        // 数据源是荐智平台：该员工已安装的技能，不是网关内置的那批
        const r = await ipcRenderer.invoke('fetch-cw-skills').catch((e) => ({ ok: false, error: e.message }));
        if (!r || !r.ok) {
          return {
            stats: [['技能总数', '—']],
            rows: [],
            empty: '读取技能失败：' + ((r && r.error) || '平台不可达')
          };
        }
        const list = r.skills || [];
        return {
          cards: list.map((sk) => ({
            name: sk.name || '未命名技能',
            desc: sk.description || '',
            scope: sk.scope || 'global',
            ok: sk.installed !== false
          })),
          empty: '这个员工还没有安装技能，可以在荐智平台的 AI 员工配置里添加'
        };
      }
    },
    sessions: {
      title: '所有会话',
      sub: '',
      async load() {
        const r = await gwRequestRetry('sessions.list', { limit: 50 });
        const items = (r && r.sessions) || [];
        return {
          stats: [['会话总数', String((r && r.totalCount) ?? items.length)]],
          rows: items.filter((x) => x && x.archived !== true).map((x) => ({
            name: sessionLabel(x),
            meta: (x.lastChannel && x.lastChannel !== 'webchat' ? x.lastChannel + ' · ' : '') + fmtTime(x.updatedAt),
            pill: x.hasActiveRun ? { ok: true, text: '进行中' } : null,
            act: () => openSession(x)
          })),
          empty: '还没有会话记录'
        };
      }
    },
    board: {
      title: '工作台',
      sub: '任务看板与运行概览',
      async load() {
        const [st, tl] = await Promise.all([
          gwRequestRetry('status', {}),
          gwRequestRetry('tasks.list', { limit: 20 }).catch(() => null)
        ]);
        const t = (st && st.tasks) || {};
        const rows = ((tl && tl.tasks) || []).map((task) => ({
          name: task.title || task.name || task.id || '任务',
          meta: [task.status, fmtTime(task.createdAt || task.updatedAt)].filter(Boolean).join(' · '),
          pill: task.status === 'running' ? { ok: true, text: '进行中' } : { text: task.status || '—' }
        }));
        return {
          stats: [
            ['任务总数', String(t.total ?? 0)],
            ['进行中', String(t.active ?? 0)],
            ['失败', String(t.failures ?? 0)]
          ],
          rows,
          empty: '当前没有后台任务',
          acts: [['打开控制台', () => openConsolePage('tasks')]]
        };
      }
    },
    usage: {
      title: '用量',
      sub: '最近 7 天的 Token 消耗与预估费用',
      async load() {
        const r = await gwRequestRetry('usage.cost', {});
        const daily = (r && r.daily) || [];
        const last7 = daily.slice(-7);
        const sum = (key) => last7.reduce((n, d) => n + (Number(d[key]) || 0), 0);
        const cost = last7.reduce((n, d) => n + (Number(d.totalCost) || 0), 0);
        return {
          stats: [
            ['输入 Token', sum('input').toLocaleString()],
            ['输出 Token', sum('output').toLocaleString()],
            ['预估消耗', cost.toFixed(2)]
          ],
          html: (() => {
            const max = Math.max(...last7.map((d) => Number(d.totalTokens) || 0), 1);
            const bars = last7.map((d) => {
              const value = Number(d.totalTokens) || 0;
              const height = Math.max(3, Math.round((value / max) * 88));
              return `<div class="bar" title="${d.date} · ${value.toLocaleString()}"><i style="height:${height}px"></i><span>${d.date.slice(5)}</span></div>`;
            }).join('');
            return `<div class="chart">${bars}</div>`;
          })(),
          rows: last7.slice().reverse().map((d) => ({
            name: d.date,
            meta: `${(Number(d.input) || 0).toLocaleString()} in / ${(Number(d.output) || 0).toLocaleString()} out`,
            pill: { text: String((Number(d.totalTokens) || 0).toLocaleString()) }
          })),
          empty: '还没有用量记录'
        };
      }
    },
    agents: {
      title: '智能体',
      sub: '可用的代理配置与默认模型',
      async load() {
        const r = await gwRequestRetry('agents.list', {});
        const agents = (r && r.agents) || [];
        return {
          stats: [['默认智能体', (r && r.defaultId) || '—'], ['数量', String(agents.length)]],
          rows: agents.map((a) => ({
            name: a.name || a.id || '—',
            meta: [a.model?.primary, a.workspace ? '工作区已配置' : ''].filter(Boolean).join(' · '),
            pill: { ok: true, text: a.id === (r && r.defaultId) ? '默认' : '可用' }
          })),
          empty: '没有配置智能体',
          acts: [['打开控制台管理', () => openConsolePage('agents')]]
        };
      }
    },
    instances: {
      title: '实例',
      sub: '本机运行时与心跳',
      async load() {
        const st = await gwRequestRetry('status', {});
        const agents = (st && st.heartbeat && st.heartbeat.agents) || [];
        return {
          stats: [
            ['运行时版本', (st && st.runtimeVersion) || '—'],
            ['会话数', String((st && st.sessions && st.sessions.count) ?? 0)],
            ['监听端口', '18789']
          ],
          rows: agents.map((a) => ({
            name: a.agentId || 'main',
            meta: `心跳 ${a.every || '—'}`,
            pill: a.enabled === false ? { text: '已停用' } : { ok: true, text: '在线' }
          })),
          empty: '运行时未上报实例信息'
        };
      }
    },
    nodes: {
      title: '节点',
      sub: '已连接的执行节点',
      async load() {
        const r = await gwRequestRetry('node.list', {});
        const nodes = (r && r.nodes) || [];
        return {
          stats: [['节点数', String(nodes.length)]],
          rows: nodes.map((n) => ({
            name: n.name || n.id || n.nodeId || '节点',
            meta: [n.platform, n.os, n.version].filter(Boolean).join(' · '),
            pill: n.connected === false ? { text: '离线' } : { ok: true, text: '在线' }
          })),
          empty: '还没有接入执行节点',
          acts: [['打开控制台配对', () => openConsolePage('devices')]]
        };
      }
    },
    plugins: {
      title: '插件',
      sub: '随客户端分发的扩展',
      async load() {
        const cfg = await gwRequestRetry('config.get', {});
        let entries = {};
        try {
          const raw = JSON.parse((cfg && cfg.raw) || '{}');
          entries = (raw.plugins && raw.plugins.entries) || {};
        } catch (e) {
          entries = {};
        }
        const list = Object.entries(entries);
        return {
          stats: [['插件数', String(list.length)]],
          rows: list.map(([id, val]) => ({
            name: id,
            meta: (val && (val.version || val.path)) || '内置扩展',
            pill: val && val.enabled === false ? { text: '已停用' } : { ok: true, text: '已启用' }
          })),
          empty: '没有已安装的插件'
        };
      }
    },
    activity: {
      title: '活动',
      sub: '最近的运行事件',
      async load() {
        const r = await gwRequestRetry('audit.list', { limit: 30 });
        const events = (r && r.events) || [];
        return {
          stats: [['事件数', String(events.length)]],
          rows: events.map((e) => ({
            name: e.action || e.kind || '事件',
            meta: [e.actor && e.actor.id, fmtTime(e.occurredAt)].filter(Boolean).join(' · '),
            pill: e.status === 'succeeded' ? { ok: true, text: '成功' } : { text: e.status || '—' }
          })),
          empty: '还没有运行事件'
        };
      }
    },
    dreams: {
      title: '梦境',
      sub: '离线记忆整理',
      async load() {
        return {
          stats: [],
          rows: [],
          empty: '当前运行时未开放记忆整理接口，可在控制台「记忆」页查看',
          acts: [['打开控制台记忆页', () => openConsolePage('memory')]]
        };
      }
    }
  };

  let pageSeq = 0;

  /** 定时任务的计划文案 */
  function cronPlanText(job) {
    const s = (job && job.schedule) || {};
    if (s.kind === 'cron' && s.expr) {
      const parts = String(s.expr).trim().split(/\s+/);
      if (parts.length === 5 && /^\d+$/.test(parts[0]) && /^\d+$/.test(parts[1])) {
        return '每天 ' + String(parts[1]).padStart(2, '0') + ':' + String(parts[0]).padStart(2, '0');
      }
      return s.expr;
    }
    if (s.kind === 'every' && s.everyMs) return '每 ' + Math.round(s.everyMs / 60000) + ' 分钟';
    if (s.kind === 'at' && s.atMs) {
      try { return new Date(s.atMs).toLocaleString('zh-CN', { hour12: false }); } catch (e) { return '一次性'; }
    }
    return s.expr || '未设置时间';
  }

  /** 本地记录的有效期文案 */
  function cronExpiryText(job) {
    const raw = localStorage.getItem('cronExpiry:' + (job && job.id));
    if (!raw) return '';
    const days = Math.ceil((Number(raw) - Date.now()) / 86400000);
    if (!Number.isFinite(days)) return '';
    if (days <= 0) return '';
    return ' · ' + days + ' 天后到期';
  }

  /** 下次执行距今多久 */
  function cronNextText(job) {
    const ms = job && job.state && job.state.nextRunAtMs;
    if (!ms) return job && job.enabled === false ? '已暂停' : '等待调度';
    const diff = ms - Date.now();
    if (diff <= 0) return '即将执行';
    const min = Math.round(diff / 60000);
    if (min < 1) return '不到 1 分钟后执行';
    if (min < 60) return min + ' 分钟后执行';
    const hr = Math.round(min / 60);
    if (hr < 24) return hr + ' 小时后执行';
    return Math.round(hr / 24) + ' 天后执行';
  }

  /** 定时任务的会话 key 就是 agent:main:cron:<jobId>，直接拼最准 */
  async function findCronSession(job) {
    if (!job || !job.id) return '';
    const exact = 'agent:main:cron:' + job.id;
    try {
      const r = await gwRequestRetry('sessions.list', { limit: 40 }, 1);
      const list = (r && r.sessions) || [];
      if (list.some((x) => x && x.key === exact)) return exact;
      // 会话可能还没进列表：只要它不是已归档的，也直接返回，让控制台自己接
      const other = list.filter((x) => x && /^agent:main:cron:/.test(x.key || '') && x.archived !== true);
      const hit = other.find((x) => x.key === exact);
      if (hit) return exact;
      return '';
    } catch (e) {
      return '';
    }
  }

  /** 定时任务列表：全部 / 进行中 / 已暂停 */
  function renderCronPage(list, data) {
    if (!list) return;
    const acts = $('#pageActs');
    if (acts) {
      acts.innerHTML = '<button type="button" class="cron-new" id="cronNew">+ 新建</button>';
      const btn = acts.querySelector('#cronNew');
      if (btn) btn.addEventListener('click', () => openCronEditor(null));
    }

    const all = data.jobs || [];

    // 本地记录的有效期到了就停用（网关不支持有效期字段）
    all.forEach((j) => {
      const raw = localStorage.getItem('cronExpiry:' + j.id);
      if (!raw) return;
      const at = Number(raw);
      if (!at || Date.now() < at) return;
      localStorage.removeItem('cronExpiry:' + j.id);
      if (j.enabled !== false) {
        j.enabled = false;
        gwRequestRetry('cron.update', { jobId: j.id, patch: { enabled: false } }, 1).catch(() => {});
        toast('任务「' + (j.name || '未命名') + '」已到期，自动停用');
      }
    });

    const on = all.filter((j) => j && j.enabled !== false);
    const off = all.filter((j) => j && j.enabled === false);
    if (!all.length) {
      list.innerHTML = '<div class="cron-empty">还没有定时任务，可以在对话里让 AI 员工创建</div>';
      return;
    }

    const card = (job) => {
      const on = job.enabled !== false;
      return `
        <div class="cron-card${on ? '' : ' is-off'}" data-job="${escapeHtml(String(job.id || ''))}">
          <div class="cron-card__hd">
            <div class="cron-card__txt">
              <div class="cron-card__nm">${escapeHtml(job.name || job.displayName || '未命名任务')}</div>
              <div class="cron-card__desc">${escapeHtml(String(job.description || job.instruction || job.task || '').slice(0, 80))}</div>
            </div>
            <div class="cron-card__right">
              <button type="button" class="cron-ico" data-act="run" title="立即运行" aria-label="立即运行">
                <svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><path d="M8 5.5v13l11-6.5z"/></svg>
              </button>
              <button type="button" class="cron-ico" data-act="edit" title="编辑" aria-label="编辑">
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
              </button>
              <button type="button" class="cron-ico" data-act="more" title="更多" aria-label="更多">
                <svg viewBox="0 0 24 24" fill="currentColor" stroke="none"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>
              </button>
              <button type="button" class="switch${on ? ' on' : ''}" data-toggle="${escapeHtml(String(job.id || ''))}" aria-label="启用或暂停"></button>
            </div>
          </div>
          <div class="cron-card__ft">
            <span class="cron-card__plan">⏱ ${escapeHtml(cronPlanText(job))}</span>
            <span class="cron-card__next">${escapeHtml(cronNextText(job) + cronExpiryText(job))}</span>
          </div>
        </div>`;
    };

    const paint = (filter) => {
      const rows = filter === 'on' ? on : filter === 'off' ? off : all;
      list.innerHTML = `
        <div class="cron-tabs">
          <button type="button" class="cron-tab${filter === 'all' ? ' is-on' : ''}" data-filter="all">全部 (${all.length})</button>
          <button type="button" class="cron-tab${filter === 'on' ? ' is-on' : ''}" data-filter="on">进行中 (${on.length})</button>
          <button type="button" class="cron-tab${filter === 'off' ? ' is-on' : ''}" data-filter="off">已暂停 (${off.length})</button>
        </div>
        <div class="cron-list">${rows.map(card).join('') || '<div class="cron-empty">这个分类下没有任务</div>'}</div>`;

      list.querySelectorAll('.cron-tab').forEach((b) => {
        b.addEventListener('click', () => paint(b.dataset.filter));
      });
      list.querySelectorAll('.cron-card').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target.closest('[data-toggle]') || e.target.closest('[data-act]')) return;
          const job = all.find((j) => String(j.id || '') === el.dataset.job);
          if (job) openCronEditor(job);
        });
      });
      list.querySelectorAll('[data-act="edit"]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const card = b.closest('.cron-card');
          const job = all.find((j) => String(j.id || '') === (card && card.dataset.job));
          if (job) openCronEditor(job);
        });
      });
      list.querySelectorAll('[data-act="run"]').forEach((b) => {
        b.addEventListener('click', async (e) => {
          e.stopPropagation();
          const card = b.closest('.cron-card');
          const job = all.find((j) => String(j.id || '') === (card && card.dataset.job));
          if (!job) return;
          b.disabled = true;
          toast('正在触发「' + (job.name || '任务') + '」…');
          try {
            // 不传 mode 默认是 due（只在到期时跑），必须 force 才会立刻执行
            await gwRequestRetry('cron.run', { jobId: job.id, mode: 'force' }, 1);
            toast('已触发执行，正在跳转到任务会话…');
            const exactKey = 'agent:main:cron:' + job.id;

            // 侧栏多刷几次：执行刚入队时还没有 hasActiveRun，刷早了会停在 now
            [0, 1500, 3500, 6000].forEach((ms) => {
              setTimeout(() => loadSideSessions().catch(() => {}), ms);
            });

            // 主路径：直接把地址切到 cron 会话（key 是确定的），不依赖列表
            setTimeout(() => {
              if (exactKey !== activeSessionKey) navigateConsoleChat(exactKey);
            }, 1500);
          } catch (err) {
            toast('触发失败：' + (err.message || '未知错误'));
          } finally {
            b.disabled = false;
          }
        });
      });
      list.querySelectorAll('[data-act="more"]').forEach((b) => {
        b.addEventListener('click', (e) => {
          e.stopPropagation();
          const card = b.closest('.cron-card');
          const job = all.find((j) => String(j.id || '') === (card && card.dataset.job));
          if (job) openCronMenu(b, job);
        });
      });
      list.querySelectorAll('[data-toggle]').forEach((b) => {
        b.addEventListener('click', async () => {
          const id = b.dataset.toggle;
          const on = b.classList.contains('on');
          b.disabled = true;
          try {
            await gwRequestRetry('cron.update', { jobId: id, patch: { enabled: !on } }, 1);
            toast(on ? '已暂停' : '已启用');
            await loadPage('cron', PAGE_DEFS.cron);
          } catch (e) {
            toast('操作失败：' + (e.message || '未知错误'));
            b.disabled = false;
          }
        });
      });
    };

    paint('all');
  }

  /** 关闭任务卡片上的更多菜单 */
  function closeCronMenu() {
    document.querySelectorAll('.cron-menu').forEach((m) => m.remove());
  }

  /** 轻量自绘下拉：原生 select 的展开列表跟着系统走，样式改不动 */
  function openPick(anchor, items, current, onPick) {
    closeCronMenu();
    const menu = document.createElement('div');
    menu.className = 'cron-menu cron-pick';
    menu.innerHTML = items.map(([v, label]) =>
      '<button type="button" data-v="' + v + '"' + (v === current ? ' class="is-on"' : '') + '>' + label + '</button>'
    ).join('');
    document.body.appendChild(menu);
    const r = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, r.left) + 'px';
    menu.style.top = (r.bottom + 4) + 'px';
    menu.style.minWidth = Math.max(120, r.width) + 'px';
    menu.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        closeCronMenu();
        onPick(b.dataset.v);
      });
    });
    setTimeout(() => {
      const off = (ev) => {
        if (!menu.contains(ev.target) && !anchor.contains(ev.target)) {
          closeCronMenu();
          document.removeEventListener('mousedown', off);
        }
      };
      document.addEventListener('mousedown', off);
    }, 0);
  }

  /** 日期范围选择：单月日历，点两下选起止 */
  function openDateRange(startMs, endMs, onDone) {
    const old = document.getElementById('cronDate');
    if (old) old.remove();

    let start = startMs || 0;
    let end = endMs || 0;
    let cursor = new Date(start || Date.now());
    cursor = new Date(cursor.getFullYear(), cursor.getMonth(), 1);

    const mask = document.createElement('div');
    mask.id = 'cronDate';
    mask.className = 'cron-modal';
    mask.innerHTML = `
      <div class="cron-cal" role="dialog" aria-modal="true" aria-label="选择日期">
        <div class="cron-cal__hd">
          <button type="button" data-nav="-1" aria-label="上个月">‹</button>
          <span id="calTitle"></span>
          <button type="button" data-nav="1" aria-label="下个月">›</button>
        </div>
        <div class="cron-cal__wk"><span>一</span><span>二</span><span>三</span><span>四</span><span>五</span><span>六</span><span>日</span></div>
        <div class="cron-cal__grid" id="calGrid"></div>
        <div class="cron-cal__ft">
          <span class="cron-cal__hint" id="calHint">选择开始日期</span>
          <span class="cron-modal__sp"></span>
          <button type="button" class="cron-cal__clear" id="calClear">清除</button>
          <button type="button" class="sbtn solid" id="calOk">确定</button>
        </div>
      </div>`;
    document.body.appendChild(mask);
    mask.classList.add('show');

    const titleEl = mask.querySelector('#calTitle');
    const gridEl = mask.querySelector('#calGrid');
    const hintEl = mask.querySelector('#calHint');

    const dayKey = (d) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
    const startOfDay = (ms) => { const d = new Date(ms); return dayKey(d); };

    const paint = () => {
      const y = cursor.getFullYear();
      const m = cursor.getMonth();
      titleEl.textContent = y + '年' + (m + 1) + '月';
      const first = new Date(y, m, 1);
      const lead = (first.getDay() + 6) % 7;   // 周一为一周起点
      const days = new Date(y, m + 1, 0).getDate();
      const today = startOfDay(Date.now());
      const cells = [];
      for (let i = 0; i < lead; i += 1) cells.push('<span class="cron-cal__cell is-blank"></span>');
      for (let d = 1; d <= days; d += 1) {
        const ms = new Date(y, m, d).getTime();
        const cls = ['cron-cal__cell'];
        if (ms === start || ms === end) cls.push('is-edge');
        else if (start && end && ms > start && ms < end) cls.push('is-range');
        if (ms < today) cls.push('is-past');
        cells.push('<button type="button" class="' + cls.join(' ') + '" data-ms="' + ms + '">' + d + '</button>');
      }
      gridEl.innerHTML = cells.join('');
      hintEl.textContent = !start ? '选择开始日期'
        : !end ? '再选结束日期'
        : '已选 ' + fmtMD(start) + ' → ' + fmtMD(end);
      gridEl.querySelectorAll('[data-ms]').forEach((b) => {
        b.addEventListener('click', () => {
          const ms = Number(b.dataset.ms);
          if (!start || (start && end)) { start = ms; end = 0; }
          else if (ms < start) { end = start; start = ms; }
          else { end = ms; }
          paint();
        });
      });
    };

    const fmtMD = (ms) => {
      const d = new Date(ms);
      return (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0');
    };

    mask.querySelectorAll('[data-nav]').forEach((b) => {
      b.addEventListener('click', () => {
        cursor = new Date(cursor.getFullYear(), cursor.getMonth() + Number(b.dataset.nav), 1);
        paint();
      });
    });
    mask.querySelector('#calClear').addEventListener('click', () => {
      mask.remove();
      onDone(null);
    });
    mask.querySelector('#calOk').addEventListener('click', () => {
      if (!start) { hintEl.textContent = '请先选开始日期'; return; }
      const finalEnd = end || start;
      // 结束日取当天 23:59:59
      const e = new Date(finalEnd);
      e.setHours(23, 59, 59, 999);
      mask.remove();
      onDone({ start, end: e.getTime() });
    });
    mask.addEventListener('click', (ev) => { if (ev.target === mask) mask.remove(); });

    paint();
  }

  /** 任务卡片「更多」菜单：查看运行记录 / 删除 */
  function openCronMenu(anchor, job) {
    closeCronMenu();
    const menu = document.createElement('div');
    menu.id = 'cronMenu';
    menu.className = 'cron-menu';
    menu.innerHTML = `
      <button type="button" data-m="runs">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="2.6"/></svg>
        查看运行记录
      </button>
      <button type="button" data-m="del" class="is-danger">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 12h10l1-12"/></svg>
        删除
      </button>`;
    document.body.appendChild(menu);

    const rect = anchor.getBoundingClientRect();
    const width = 148;
    menu.style.left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.right - width)) + 'px';
    menu.style.top = (rect.bottom + 6) + 'px';

    const close = (ev) => {
      if (ev && (menu.contains(ev.target) || anchor.contains(ev.target))) return;
      closeCronMenu();
      document.removeEventListener('mousedown', close);
    };
    setTimeout(() => document.addEventListener('mousedown', close), 0);

    menu.querySelector('[data-m="runs"]').addEventListener('click', () => {
      closeCronMenu();
      openCronRuns(job);
    });
    menu.querySelector('[data-m="del"]').addEventListener('click', async () => {
      closeCronMenu();
      if (!window.confirm('删除定时任务「' + (job.name || '未命名') + '」？')) return;
      try {
        await gwRequestRetry('cron.remove', { jobId: job.id }, 1);
        toast('已删除');
        await loadPage('cron', PAGE_DEFS.cron);
      } catch (e) {
        toast('删除失败：' + (e.message || '未知错误'));
      }
    });
  }

  /** 任务运行记录弹窗；poll=true 时等新记录出来 */
  let cronRunsTimer = null;

  async function openCronRuns(job, opts) {
    const polling = !!(opts && opts.poll);
    if (cronRunsTimer) { clearTimeout(cronRunsTimer); cronRunsTimer = null; }

    const old = document.getElementById('cronRuns');
    if (old) old.remove();
    const mask = document.createElement('div');
    mask.id = 'cronRuns';
    mask.className = 'cron-modal';
    mask.innerHTML = `
      <div class="cron-modal__box" role="dialog" aria-modal="true">
        <button type="button" class="cron-modal__x" aria-label="关闭">×</button>
        <h3>${escapeHtml(job.name || '未命名任务')} · 运行记录</h3>
        <div class="cron-runs" id="crList"><div class="cron-runs__empty">正在读取…</div></div>
      </div>`;
    document.body.appendChild(mask);
    mask.classList.add('show');
    const listEl = mask.querySelector('#crList');
    const close = () => {
      if (cronRunsTimer) { clearTimeout(cronRunsTimer); cronRunsTimer = null; }
      mask.classList.remove('show');
    };
    mask.querySelector('.cron-modal__x').addEventListener('click', close);
    mask.addEventListener('click', (e) => { if (e.target === mask) close(); });

    const startedAt = Date.now();
    const fmt = (ms) => {
      try {
        return new Date(ms).toLocaleString('zh-CN', {
          hour12: false, month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit'
        });
      } catch (e) { return '—'; }
    };

    const fetchAndRender = async () => {
      let entries = [];
      try {
        const r = await gwRequestRetry('cron.runs', { jobId: job.id, limit: 20 }, 1);
        entries = (r && r.entries) || [];
      } catch (e) {
        listEl.innerHTML = '<div class="cron-runs__empty">读取失败：' + escapeHtml(e.message || '未知错误') + '</div>';
        return null;
      }
      if (!mask.classList.contains('show')) return entries;
      if (!entries.length) {
        listEl.innerHTML = '<div class="cron-runs__empty">还没有运行记录</div>';
        return entries;
      }
      listEl.innerHTML = entries.map((it) => {
        const ok = it.status !== 'error' && it.status !== 'failed';
        const meta = [];
        if (it.durationMs) meta.push('耗时 ' + Math.max(1, Math.round(it.durationMs / 1000)) + 's');
        if (it.model) meta.push(it.model);
        if (it.deliveryStatus) meta.push('投递 ' + it.deliveryStatus);
        return `
          <div class="cron-run">
            <div class="cron-run__hd">
              <span class="cron-run__time">${escapeHtml(fmt(it.runAtMs || it.ts))}</span>
              <span class="pill${ok ? ' ok' : ''}"><span class="d"></span>${escapeHtml(it.status || it.action || '已完成')}</span>
            </div>
            <div class="cron-run__sum">${escapeHtml(String(it.summary || it.error || '').slice(0, 240) || '（无输出）')}</div>
            ${meta.length ? `<div class="cron-run__meta">${escapeHtml(meta.join(' · '))}</div>` : ''}
          </div>`;
      }).join('');
      return entries;
    };

    await fetchAndRender();
    if (!polling) return;

    const tick = async () => {
      if (!mask.classList.contains('show')) return;
      const entries = await fetchAndRender();
      const hit = (entries || []).some((it) => (it.runAtMs || it.ts || 0) >= startedAt - 2000);
      if (hit || Date.now() - startedAt > 90000) return;
      cronRunsTimer = setTimeout(tick, 2500);
    };
    cronRunsTimer = setTimeout(tick, 2500);
  }

  /** 定时任务编辑器：名称 / 提示词 / 重复 / 时间（或间隔）/ 启用 */  /** 定时任务编辑器：名称 / 提示词 / 重复 / 时间（或间隔）/ 启用 */
  function openCronEditor(job) {
    const isEdit = !!job;
    const old = document.getElementById('cronEditor');
    if (old) old.remove();

    const mask = document.createElement('div');
    mask.id = 'cronEditor';
    mask.className = 'cron-modal';
    mask.innerHTML = `
      <div class="cron-modal__box" role="dialog" aria-modal="true">
        <button type="button" class="cron-modal__x" aria-label="关闭">×</button>
        <h3>${isEdit ? '编辑定时任务' : '新建定时任务'}</h3>
        <input class="cron-modal__name" id="ceName" placeholder="任务名称" autocomplete="off">
        <div class="cron-modal__editor">
          <textarea class="cron-modal__ta" id="ceMsg" placeholder="描述你的任务，例如：每天上午 10 点检索一条行业新闻并汇报"></textarea>
          <div class="cron-modal__tools">
            <span class="cron-tip">🤖 Auto · 默认权限</span>
          </div>
        </div>
        <div class="cron-modal__grid">
          <div class="cron-field">
            <span class="cron-field__k">重复</span>
            <button type="button" class="cron-pick__btn" id="ceRepeat"><span>每天</span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>
            </button>
          </div>
          <label class="cron-field" id="ceTimeField">
            <span class="cron-field__k">时间</span>
            <span class="cron-field__v"><input type="time" id="ceTime" step="60"></span>
          </label>
          <label class="cron-field" id="ceEveryField" hidden>
            <span class="cron-field__k">每隔</span>
            <span class="cron-field__v cron-field__v--inline">
              <input type="number" id="ceEvery" min="1" max="168" step="1">
              <span class="cron-unit">小时</span>
            </span>
          </label>
          <div class="cron-field">
            <span class="cron-field__k">有效期</span>
            <button type="button" class="cron-pick__btn" id="ceExpiry"><span>长期有效</span>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="m6 9 6 6 6-6"/></svg>
            </button>
          </div>
        </div>
        <div class="cron-modal__err" id="ceErr" hidden></div>
        <div class="cron-modal__ft">
          <span class="cron-modal__sp"></span>
          <button type="button" class="sbtn" id="ceCancel">取消</button>
          <button type="button" class="sbtn solid" id="ceSave">确定</button>
        </div>
      </div>`;
    document.body.appendChild(mask);

    // 解析现有任务：cron 表达式反推重复方式，every 取小时数
    let repeat = 'daily';
    let timeVal = '09:00';
    let everyH = 1;
    const sc = (job && job.schedule) || {};
    if (sc.kind === 'every' && sc.everyMs) {
      repeat = 'every';
      everyH = Math.max(1, Math.round(sc.everyMs / 3600000));
    } else if (sc.kind === 'cron' && sc.expr) {
      const parts = String(sc.expr).trim().split(/\s+/);
      if (parts.length === 5) {
        const mm = /^\d+$/.test(parts[0]) ? String(parts[0]).padStart(2, '0') : '00';
        const hh = /^\d+$/.test(parts[1]) ? String(parts[1]).padStart(2, '0') : '09';
        timeVal = hh + ':' + mm;
        if (parts[2] !== '*' || parts[3] !== '*' || parts[4] !== '*') {
          repeat = parts[4] !== '*' ? 'weekly' : 'monthly';
        }
      }
    }

    const errEl = mask.querySelector('#ceErr');
    const showErr = (msg) => { errEl.hidden = false; errEl.textContent = msg; };
    const hideErr = () => { errEl.hidden = true; errEl.textContent = ''; };

    mask.querySelector('#ceName').value = (job && job.name) || '';
    mask.querySelector('#ceMsg').value = (job && job.payload && (job.payload.message || job.payload.text)) || '';
    mask.querySelector('#ceTime').value = timeVal;
    mask.querySelector('#ceEvery').value = everyH;

    const REPEAT_LABEL = { daily: '每天', weekly: '每周一', monthly: '每月 1 号', every: '间隔' };
    const EXPIRY_OPTS = [['forever', '长期有效'], ['custom', '选择日期']];
    let repeatVal = repeat;
    let expiryVal = 'forever';
    let expiryStart = 0;
    let expiryEnd = 0;
    if (job && job.id) {
      const savedEnd = Number(localStorage.getItem('cronExpiry:' + job.id) || 0);
      const savedStart = Number(localStorage.getItem('cronExpiryStart:' + job.id) || 0);
      if (savedEnd) { expiryVal = 'custom'; expiryEnd = savedEnd; expiryStart = savedStart || savedEnd; }
    }

    const repeatBtn = mask.querySelector('#ceRepeat');
    const expiryBtn = mask.querySelector('#ceExpiry');
    const fmtRange = (a, b) => {
      const f = (ms) => {
        const d = new Date(ms);
        return (d.getMonth() + 1) + '-' + String(d.getDate()).padStart(2, '0');
      };
      return f(a) + ' → ' + f(b);
    };
    const setRepeatLabel = () => { repeatBtn.querySelector('span').textContent = REPEAT_LABEL[repeatVal] || '每天'; };
    const setExpiryLabel = () => {
      expiryBtn.querySelector('span').textContent =
        expiryVal === 'custom' && expiryEnd ? fmtRange(expiryStart, expiryEnd) : '长期有效';
    };
    const syncRepeat = () => {
      const isEvery = repeatVal === 'every';
      mask.querySelector('#ceTimeField').hidden = isEvery;
      mask.querySelector('#ceEveryField').hidden = !isEvery;
    };
    repeatBtn.addEventListener('click', () => {
      openPick(repeatBtn, Object.keys(REPEAT_LABEL).map((k) => [k, REPEAT_LABEL[k]]), repeatVal, (v) => {
        repeatVal = v;
        setRepeatLabel();
        syncRepeat();
      });
    });
    expiryBtn.addEventListener('click', () => {
      openPick(expiryBtn, EXPIRY_OPTS, expiryVal === 'custom' ? 'custom' : 'forever', (v) => {
        if (v === 'custom') {
          openDateRange(expiryStart, expiryEnd, (range) => {
            if (!range) { expiryVal = 'forever'; expiryStart = 0; expiryEnd = 0; }
            else { expiryVal = 'custom'; expiryStart = range.start; expiryEnd = range.end; }
            setExpiryLabel();
          });
        } else {
          expiryVal = 'forever';
          expiryStart = 0;
          expiryEnd = 0;
          setExpiryLabel();
        }
      });
    });
    setRepeatLabel();
    setExpiryLabel();
    syncRepeat();

    mask.querySelector('.cron-modal__x').addEventListener('click', () => mask.classList.remove('show'));
    mask.querySelector('#ceCancel').addEventListener('click', () => mask.classList.remove('show'));
    mask.addEventListener('click', (e) => { if (e.target === mask) mask.classList.remove('show'); });

    mask.querySelector('#ceSave').addEventListener('click', async () => {
      const save = mask.querySelector('#ceSave');
      const name = (mask.querySelector('#ceName').value || '').trim();
      const msg = (mask.querySelector('#ceMsg').value || '').trim();
      const repeatNow = repeatVal;
      const enabled = isEdit ? job.enabled !== false : true;
      if (!name) { showErr('请填写任务名称'); return; }
      if (!msg) { showErr('请填写任务内容'); return; }

      let schedule;
      if (repeatNow === 'every') {
        const h = Number(mask.querySelector('#ceEvery').value) || 1;
        schedule = { kind: 'every', everyMs: h * 3600000 };
      } else {
        const t = (mask.querySelector('#ceTime').value || '09:00').split(':');
        const mm = Number(t[1]) || 0;
        const hh = Number(t[0]) || 0;
        const dayPart = repeatNow === 'weekly' ? '* * 1' : repeatNow === 'monthly' ? '1 * *' : '* * *';
        schedule = { kind: 'cron', expr: mm + ' ' + hh + ' ' + dayPart, tz: 'Asia/Shanghai' };
      }

      save.disabled = true;
      save.textContent = '保存中…';
      try {
        let targetId = isEdit ? job.id : '';
        if (isEdit) {
          await gwRequestRetry('cron.update', {
            jobId: job.id,
            patch: { name, schedule, enabled, payload: { kind: 'agentTurn', message: msg } }
          }, 1);
        } else {
          const created = await gwRequestRetry('cron.add', {
            name,
            schedule,
            sessionTarget: 'isolated',
            payload: { kind: 'agentTurn', message: msg },
            enabled
          }, 1);
          targetId = (created && (created.id || (created.job && created.job.id))) || '';
        }
        // 有效期网关不认字段，记在本地，到期由客户端把任务停用
        if (targetId) {
          if (expiryVal === 'custom' && expiryEnd) {
            localStorage.setItem('cronExpiry:' + targetId, String(expiryEnd));
            localStorage.setItem('cronExpiryStart:' + targetId, String(expiryStart));
          } else {
            localStorage.removeItem('cronExpiry:' + targetId);
            localStorage.removeItem('cronExpiryStart:' + targetId);
          }
        }
        mask.classList.remove('show');
        toast(isEdit ? '已保存' : '已创建');
        await loadPage('cron', PAGE_DEFS.cron);
      } catch (e) {
        save.disabled = false;
        save.textContent = '确定';
        showErr('保存失败：' + (e.message || '未知错误'));
      }
    });

    mask.classList.add('show');
    setTimeout(() => { try { mask.querySelector('#ceName').focus(); } catch (e) { /* ignore */ } }, 60);
  }

  /** 技能详情：卡片点开后的只读弹层 */  /** 技能详情：卡片点开后的只读弹层 */
  function showSkillDetail(card) {
    let mask = $('#skDetail');
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'skDetail';
      mask.className = 'sk-detail';
      mask.innerHTML = `
        <div class="sk-detail__box" role="dialog" aria-modal="true" aria-label="技能详情">
          <button type="button" class="sk-detail__x" aria-label="关闭">×</button>
          <div class="sk-detail__hd">
            <span class="sk-detail__ico" id="skDIco"></span>
            <div>
              <h3 id="skDNm"></h3>
              <p id="skDMeta"></p>
            </div>
          </div>
          <p class="sk-detail__desc" id="skDDesc"></p>
        </div>`;
      document.body.appendChild(mask);
      mask.addEventListener('click', (e) => { if (e.target === mask) mask.classList.remove('show'); });
      mask.querySelector('.sk-detail__x').addEventListener('click', () => mask.classList.remove('show'));
      document.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') mask.classList.remove('show');
      });
    }
    mask.querySelector('#skDIco').textContent = String(card.name || '技').slice(0, 1);
    mask.querySelector('#skDNm').textContent = card.name || '未命名技能';
    mask.querySelector('#skDMeta').textContent =
      (card.scope === 'user' ? '个人技能' : '平台技能') + ' · ' + (card.ok ? '可用' : '平台里缺少这个技能');
    mask.querySelector('#skDDesc').textContent = card.desc || '暂无描述';
    mask.classList.add('show');
  }

  function renderPage(name, def, data, error) {
    const title = $('#pageTitle');
    if (title) title.textContent = def.title;
    const sub = $('#pageSub');
    if (sub) sub.textContent = def.sub || '';

    const list = $('#pageList');
    const acts = $('#pageActs');
    if (acts) acts.innerHTML = '';

    if (error) {
      if (list) list.innerHTML = `<div class="empty">读取失败：${escapeHtml(error)}</div>`;
      return;
    }

    // 定时任务：自定义列表（卡片 + 筛选 + 开关）
    if (data.kind === 'cron') {
      renderCronPage(list, data);
      return;
    }

    // 卡片型页面（如技能）：不走表格，直接渲染卡片网格
    if (Array.isArray(data.cards)) {
      if (!list) return;
      if (!data.cards.length) {
        list.innerHTML = `<div class="empty">${escapeHtml(data.empty || '暂无内容')}</div>`;
        return;
      }
      list.innerHTML = `<div class="sk-grid">${data.cards.map((c, i) => `
        <button type="button" class="sk-card" data-idx="${i}">
          <div class="sk-card__hd">
            <span class="sk-card__ico">${escapeHtml(String(c.name || '技').slice(0, 1))}</span>
            <span class="sk-card__nm">${escapeHtml(c.name || '未命名技能')}</span>
          </div>
          <p class="sk-card__desc">${escapeHtml(c.desc || '暂无描述')}</p>
          <div class="sk-card__ft">
            <span class="pill${c.ok ? ' ok' : ''}"><span class="d"></span>${c.ok ? '可用' : '缺失'}</span>
            <span class="sk-card__more">查看详情</span>
          </div>
        </button>`).join('')}</div>`;
      list.querySelectorAll('.sk-card').forEach((el) => {
        el.addEventListener('click', () => {
          const card = data.cards[Number(el.dataset.idx)];
          if (card) showSkillDetail(card);
        });
      });
      return;
    }

    const stats = data.stats || [];
    const rows = data.rows || [];
    const statsHtml = stats.length
      ? `<div class="pstats">${stats.map(([k, v]) => `<div class="kvrow"><span class="k">${escapeHtml(k)}</span><span class="v">${escapeHtml(v)}</span></div>`).join('')}</div>`
      : '';
    const rowsHtml = rows.length
      ? rows.map((row, i) => {
        const pill = row.pill ? `<span class="pill${row.pill.ok ? ' ok' : ''}"><span class="d"></span>${escapeHtml(row.pill.text)}</span>` : '';
        const action = row.action ? `<button class="sbtn rowact" data-act="${i}">${escapeHtml(row.action.label)}</button>` : '';
        return `<div class="lrow${row.act ? ' clickable' : ''}" data-row="${i}"><span class="nm">${escapeHtml(row.name)}</span><span class="meta">${escapeHtml(row.meta || '')}</span>${action}${pill}</div>`;
      }).join('')
      : `<div class="empty">${escapeHtml(data.empty || '暂无数据')}</div>`;

    if (list) {
      list.innerHTML = statsHtml + (data.html || '') + rowsHtml;
      list.querySelectorAll('.lrow.clickable').forEach((el) => {
        el.addEventListener('click', (e) => {
          if (e.target.closest('.rowact')) return;
          const row = rows[Number(el.dataset.row)];
          if (row && row.act) row.act();
        });
      });
      list.querySelectorAll('.rowact').forEach((el) => {
        el.addEventListener('click', (e) => {
          e.stopPropagation();
          const row = rows[Number(el.dataset.act)];
          if (row && row.action) row.action.handler();
        });
      });
    }

    (data.acts || []).forEach(([label, handler]) => {
      if (!acts) return;
      const btn = document.createElement('button');
      btn.className = 'sbtn';
      btn.textContent = label;
      btn.addEventListener('click', handler);
      acts.appendChild(btn);
    });
  }

  async function loadPage(name, def, retry) {
    const seq = ++pageSeq;
    const attempt = retry || 0;
    renderPage(name, def, { stats: [], rows: [], empty: (!runtimeReady || attempt) ? '正在启动…' : '正在读取…' });
    try {
      const data = await def.load();
      if (seq !== pageSeq) return;
      renderPage(name, def, data);
    } catch (e) {
      if (seq !== pageSeq) return;
      const msg = e.message || '网关未就绪';
      const notReady = /无法连接网关|网关尚未就绪|未取得网关令牌|网关响应超时|连接已关闭|not ready/i.test(msg);
      if (notReady && attempt < 8) {
        renderPage(name, def, { stats: [], rows: [], empty: '正在启动…' });
        setTimeout(() => {
          if (currentView === name) loadPage(name, def, attempt + 1);
        }, 2500);
        return;
      }
      renderPage(name, def, null, msg);
    }
  }

  async   function showView(name) {
    currentView = name;
    // 进入菜单页就不再算「停在新会话里」，选中态只能有一个
    draftMode = false;
    setNewSessionCurrent(false);
    // 菜单和会话不能同时选中：会话 key 留着，回对话时再亮
    markSideActive('');
    const layer = $('#viewsLayer');
    if (layer) layer.classList.add('show');
    const def = PAGE_DEFS[name];
    const targetId = def ? 'view-page' : 'view-' + name;
    $$('.view').forEach((v) => v.classList.toggle('on', v.id === targetId));
    const crumb = $('#crumb');
    if (crumb) crumb.textContent = def ? def.title : (VIEW_TITLE[name] || '概览');
    $$('[data-view]').forEach((b) => b.classList.toggle('on', b.dataset.view === name));
    if (name === 'overview') loadRuntimeStats();
    if (def) await loadPage(name, def);
  }

  function enterRuntime(title) {
    const layer = $('#viewsLayer');
    if (layer) layer.classList.remove('show');
    // 从菜单页回到对话，把之前那个会话重新点亮
    if (activeSessionKey) markSideActive(activeSessionKey);
    const crumb = $('#crumb');
    if (crumb) crumb.textContent = title || '对话';
    $$('[data-view]').forEach((b) => b.classList.remove('on'));
  }

  /** 代理点击 renderer.js 绑定的隐藏入口，保证业务逻辑只有一份 */
  function proxyClick(id, label) {
    enterRuntime(label);
    const el = document.getElementById(id);
    if (el) {
      el.click();
    } else {
      toast('该入口当前不可用');
    }
  }

  /* ==================== 设置中心 ==================== */
  /* ------------------------------------------------------------
     以下设置面板逻辑已迁移到独立窗口（renderer/settings-window.js）。
     这里保留是为了兜住历史调用点（元素已移除，全部判空跳过，不会生效）。
     新增设置项请改 settings.html + settings-window.js，不要在这里加。
  ------------------------------------------------------------ */
  const SETTINGS_TITLES = {
    general: '通用', channels: '渠道', agent: 'AI 员工', gateway: '连接与网关',
    appearance: '外观', menu: '侧栏菜单', logs: '日志', account: '账号', about: '关于'
  };

  /** 设置是独立窗口，主窗口只负责把它叫起来（单例复用） */
  function openSettings(panel) {
    ipcRenderer.invoke('open-settings-window', { panel: panel || 'general' })
      .then((r) => {
        if (!r || r.ok !== true) toast('无法打开设置窗口');
      })
      .catch(() => toast('无法打开设置窗口'));
  }

  /** 兼容旧调用：独立窗口里由窗口自己关闭 */
  function closeSettings() {
    /* 主窗口不再维护设置弹窗，保留空实现避免调用点报错 */
  }

  function selectPanel(name) {
    const key = SETTINGS_TITLES[name] ? name : 'general';
    $$('#scNav .n').forEach((b) => b.classList.toggle('on', b.dataset.panel === key));
    $$('.sc-pane').forEach((p) => p.classList.toggle('on', p.id === 'sc-' + key));
    text('scTitle', SETTINGS_TITLES[key]);
    const pane = $('.sc-panes');
    if (pane) pane.scrollTop = 0;
  }

  function menuOrdered() {
    const saved = store.get('menuOrder', null);
    // 侧栏只排「已接入」的项（soon 的还没页面）
    const ready = SIDE_MENU_ITEMS.filter((m) => !m.soon);
    if (!Array.isArray(saved) || !saved.length) return ready.slice();
    const map = new Map(ready.map((m) => [m.key, m]));
    const out = [];
    saved.forEach((k) => {
      if (map.has(k)) { out.push(map.get(k)); map.delete(k); }
    });
    map.forEach((m) => out.push(m));
    return out;
  }

  /** 按设置里保存的顺序和显隐，重排侧栏菜单按钮 */
  function applyMenuLayout() {
    const host = document.querySelector('#sdNav .nav-section__items');
    if (!host) return;
    const vis = menuVisible();
    const items = menuOrdered();
    const more = host.querySelector('#sdMore');
    items.forEach((m) => {
      const btn = host.querySelector('[data-view="' + m.key + '"]');
      if (!btn) return;
      btn.style.display = vis[m.key] === false ? 'none' : '';
      host.insertBefore(btn, more || null);
    });
    if (more) host.appendChild(more);
  }

  function menuVisible() {
    const saved = store.get('menuVisible', null);
    return saved && typeof saved === 'object' ? saved : {};
  }

  async function refreshSettings() {
    // 开关
    $$('#settingsMask [data-pref]').forEach((el) => {
      const key = el.dataset.pref;
      // 「启动时展开侧栏」默认开，不能按 undefined 当关处理
      const on = key === 'sideOpenOnLaunch'
        ? store.get('sideOpenOnLaunch', true) !== false
        : !!currentPrefs[key];
      el.classList.toggle('on', on);
    });
    const proxy = $('#setProxy');
    if (proxy) proxy.value = currentPrefs.proxyUrl || '';

    const host = $('#setMenuList');
    if (host) {
      const vis = menuVisible();
      const items = menuOrdered();
      host.innerHTML = items.map((m, i) => `
        <div class="srow" data-key="${m.key}">
          <div class="txt"><div class="lab">${m.name}</div></div>
          <div class="ord">
            <button data-move="-1" ${i === 0 ? 'disabled' : ''} title="上移">↑</button>
            <button data-move="1" ${i === items.length - 1 ? 'disabled' : ''} title="下移">↓</button>
          </div>
          <button class="switch${vis[m.key] === false ? '' : ' on'}" data-menu-visible="${m.key}"></button>
        </div>`).join('');
  
    // 主题与字号
    $$('#segTheme button').forEach((b) => b.classList.toggle('on', b.dataset.theme === themeMode));
    $$('#segFont button').forEach((b) => b.classList.toggle('on', Number(b.dataset.font) === Number(store.get('font', 3))));

    // 渠道
    const w = channelState.wechat;
    const d = channelState.ding;
    text('setWechatHint', w === null ? '读取中…' : w ? '已绑定，可在微信里下发指令' : '未绑定，扫码后可使用微信助理');
    text('setDingHint', d === null ? '读取中…' : d ? '已绑定，群聊可直接 @AI 员工' : '未绑定，配置机器人后使用');
    const applyPill = (el, bound, text) => {
      if (!el) return;
      el.style.display = bound ? '' : 'none';
      if (bound) pill(el, true, text);
    };
    applyPill($('#setWechatPill'), w === true, '已绑定');
    applyPill($('#setDingPill'), d === true, '已绑定');
    const wb = $('#setWechatBtn');
    if (wb) wb.textContent = w ? '管理' : '绑定';
    const db = $('#setDingBtn');
    if (db) db.textContent = d ? '管理' : '绑定';

    // 账号
    const st = cachedState || {};
    const activated = st.needEnroll === false;
    text('setAuthHint', st.serverReachable ? '已与平台通信' : '平台暂不可达');
    pill($('#setAuthPill'), activated, activated ? '已授权' : '未授权');
    text('setAccName', ($('#userName') && $('#userName').textContent) || 'AI 员工');
    text('setAgentName', ($('#userName') && $('#userName').textContent) || 'AI 员工');

    // 网关与运行时
    text('setGatewayUrl', currentMainUrl() || '—');
    text('setAboutUrl', currentMainUrl() || '—');
    const status = $('#statusText') ? $('#statusText').textContent : '未知';
    pill($('#setGatewayPill'), status === '运行中', status);

    // 配置类信息
    try {
      const cfg = await gwRequestRetry('config.get', {}, 2);
      const raw = JSON.parse((cfg && cfg.raw) || '{}');
      const ws = (raw.agents && raw.agents.defaults && raw.agents.defaults.workspace) || '';
      text('setWorkDir', ws || '—');
      const model = (raw.agents && raw.agents.defaults && raw.agents.defaults.model) || '';
      text('setAgentModel', (typeof model === 'string' ? model : model.primary) || '—');
      const mcp = Object.keys((raw.mcp && raw.mcp.servers) || {}).length;
      text('setMcp', mcp ? mcp + ' 个服务' : '未配置');
    } catch (e) { /* 网关未就绪 */ }

    try {
      const ag = await gwRequestRetry('agents.list', {}, 1);
      const a = ag && ag.agents && ag.agents[0];
      if (a && a.model && a.model.primary) text('setAgentModel', a.model.primary);
    } catch (e) { /* ignore */ }

    try {
      const ver = await ipcRenderer.invoke('runtime-version');
      text('setAboutVer', ver && ver.ok && ver.version ? 'v' + ver.version : '—');
    } catch (e) {
      text('setAboutVer', '—');
    }

    // 侧栏菜单
  }
  }


  function renderMoreMenu() {
    const host = $('#moreList');
    if (!host) return;
    const vis = menuVisible();
    host.innerHTML = menuOrdered().filter((m) => vis[m.key] !== false).map((m) => `<button class="mi2" data-view="${m.key}">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">${MENU_ICONS[m.key] || ''}</svg>
        <span>${m.name}</span>
      </button>`).join('');
  }

  /* ==================== 弹层 ==================== */
  function showUserPop(show) {
    const pop = $('#userPop');
    if (!pop) return;
    pop.classList.toggle('show', show);
  }

  // 移动端浮层：状态提到模块级，二维码渲染失败时也能收起浮层
  let mobilePinned = false;
  let mobileExitTimer = null;
  /** 取消待隐藏（指针重新进入浮窗 / 再次打开时） */
  function cancelMobileExit() {
    clearTimeout(mobileExitTimer);
    mobileExitTimer = null;
  }

  /** 延迟隐藏：只用于「图标 → 浮窗」之间那几十毫秒的过渡 */
  function hideMobileSoon(delay) {
    cancelMobileExit();
    mobileExitTimer = setTimeout(() => {
      mobileExitTimer = null;
      showMobile(false);
    }, delay);
  }

  function showMobile(show) {
    const pop = $('#mobilePop');
    if (!pop) return;
    pop.classList.toggle('show', show);
  }

  /* ==================== 网关 RPC ====================
     外壳要读两类运行时数据：移动端配对二维码、最近会话。都走 OpenClaw
     网关自己的 WebSocket 协议，不依赖控制台页面的 DOM 或内部状态。

     协议要点（参考 openclaw docs/gateway/protocol）：
       · 连上后网关先发 event:connect.challenge，带 nonce
       · 客户端回 req:connect，鉴权用主进程保管的 gateway token
       · client.mode 必须是 'cli' 才拿得到 operator 权限，'ui' 只有空权限
       · 之后所有调用都是 {type:'req', id, method, params}
  ================================================== */
  /**
   * 网关调用统一走主进程：renderer 里直接 new WebSocket 会被网关按 Origin 拒绝
   * （gateway.controlUi.allowedOrigins 只放行网关自身的 host），表现就是
   * 「origin not allowed (open the Control UI from the gateway host...)」。
   */
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  async function gatewayToken() {
    try {
      const info = await ipcRenderer.invoke('get-gateway-token');
      return (info && (info.token || info.gatewayToken)) || '';
    } catch (e) {
      return '';
    }
  }

  async function gwRequest(method, params) {
    const res = await ipcRenderer.invoke('gw-rpc', { method, params: params || {} });
    if (!res || res.ok !== true) {
      const err = new Error((res && res.error) || '网关未响应');
      err.retryable = !!(res && res.retryable);
      throw err;
    }
    return res.payload;
  }

  /** 网关刚起来时会回 "gateway starting; retry shortly"，重试几次即可 */
  async function gwRequestRetry(method, params, times = 3) {
    let last = null;
    for (let i = 0; i < times; i += 1) {
      try {
        return await gwRequest(method, params);
      } catch (e) {
        last = e;
        const retriable = e.retryable || /starting|retry shortly|not ready|重试/i.test(e.message || '');
        if (!retriable || i === times - 1) throw e;
        await sleep(900);
      }
    }
    throw last;
  }

  /* ---------------- 移动端配对二维码 ----------------
     device.pair.setupCode 返回 qrDataUrl（PNG data URL），直接画在浮层里。
     配对码有效期内复用，避免每次悬停都新签一个。
  ------------------------------------------------------ */
  let pairQrCache = '';
  let pairQrAt = 0;
  const PAIR_QR_TTL = 5 * 60 * 1000;

  async function fetchPairQr() {
    const result = await gwRequestRetry('device.pair.setupCode', { includeQr: true });
    return (result && (result.qrDataUrl || result.qr)) || '';
  }

  let pairQrPending = null;

  async function ensurePairQr() {
    const box = $('#mQrBox');
    if (!box) return;
    if (pairQrCache && Date.now() - pairQrAt < PAIR_QR_TTL) {
      box.innerHTML = `<img src="${pairQrCache}" alt="配对二维码" />`;
      return;
    }
    if (pairQrPending) return;
    box.innerHTML = '<div class="mp-qr-holder">正在生成…</div>';
    pairQrPending = (async () => {
      try {
        const qr = await fetchPairQr();
        if (qr) {
          pairQrCache = qr;
          pairQrAt = Date.now();
          box.innerHTML = `<img src="${qr}" alt="配对二维码" />`;
          return;
        }
        throw new Error('未返回二维码');
      } catch (e) {
        box.innerHTML = `<div class="mp-qr-holder">二维码生成失败：${escapeHtml(e.message || '网关未就绪')}<br><button class="sbtn" id="mOpenNodes">打开节点页</button></div>`;
        const btn = $('#mOpenNodes');
        if (btn) {
          btn.addEventListener('click', () => {
            mobilePinned = false;
            showMobile(false);
            openDevicePairing();
          });
        }
      } finally {
        pairQrPending = null;
      }
    })();
  }

  /**
   * 移动端：直接使用 OpenClaw 自带的「节点」页配对设备，
   * 不再自建二维码弹窗（避免两套入口、两套状态）。
   */
  function openDevicePairing() {
    enterRuntime('节点');
    const wv = $('#gatewayWebview');
    const fallback = () => toast('请在控制台「更多 → 节点」中配对移动设备');
    if (!consoleReady(wv)) {
      fallback();
      return;
    }
    try {
      wv.executeJavaScript(`(() => {
        const els = [...document.querySelectorAll('a[href], button, [role="button"]')];
        const hit = els.find((el) => {
          const href = el.getAttribute('href') || '';
          const label = (el.textContent || '').trim();
          return href.includes('nodes') || label === '节点' || label === 'Nodes';
        });
        if (!hit) return 'none';
        hit.click();
        return 'ok';
      })()`).then((r) => {
        if (r !== 'ok') fallback();
      }).catch(fallback);
    } catch (e) {
      fallback();
    }
  }

  /* ==================== 最近会话 ====================
     数据来自网关 sessions.list，标题取 displayName / origin.label，
     点击在控制台里切到对应会话（优先点它自己的会话链接，保留 SPA 路由）。
  ================================================== */
  let activeSessionKey = '';
  // 运行时没起来之前不查会话：避免启动阶段在左栏刷出「无法连接网关」
  let runtimeReady = false;
  let currentPrefs = {};

  function relTime(ts) {
    if (!ts) return '';
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return '';
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    const pad = (n) => String(n).padStart(2, '0');
    if (sameDay) return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
    const y = new Date(now.getTime() - 86400000);
    if (d.toDateString() === y.toDateString()) return '昨天';
    if (d.getFullYear() === now.getFullYear()) return `${d.getMonth() + 1}-${pad(d.getDate())}`;
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  }

  /** 来自 transcript 首条用户消息的标题，主界面比网关更准 */
  let sessionTitles = {};
  let sessionTitlesAt = 0;

  async function loadSessionTitles(force) {
    if (!force && sessionTitlesAt && Date.now() - sessionTitlesAt < 30000) return;
    try {
      const r = await ipcRenderer.invoke('read-session-titles');
      if (r && r.ok && r.titles) {
        sessionTitles = r.titles;
        sessionTitlesAt = Date.now();
      }
    } catch (e) { /* 忽略，回落到默认命名 */ }
  }

  function sessionLabel(s) {
    // 主会话是对外统一口径，不跟随用户重命名
    if (/^agent:[^:]+:main$/.test(s.key || '')) return '助理';
    const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
    // 原生重命名写的是 label 字段，优先取它
    const direct = pick(s.label) || pick(s.displayName) || pick(s.title) || (s.origin && pick(s.origin.label));
    if (direct) return direct;
    // 没有名字时用对话的第一句问题当标题
    const fromTranscript = pick(sessionTitles[s.key || '']);
    if (fromTranscript) return fromTranscript;
    const ch = s.lastChannel || (s.origin && (s.origin.channel || s.origin.provider)) || '';
    return !ch || ch === 'webchat' ? '工作台对话'
      : ch === 'dingtalk-connector' ? '钉钉会话' : ch;
  }

  async function loadRuntimeStats() {
    try {
      const [st, ag] = await Promise.all([
        gwRequestRetry('status', {}, 2),
        gwRequestRetry('agents.list', {}, 2).catch(() => null)
      ]);
      if (!st) return;
      // 网关 status 不带运行时版本，直接问主进程读内置 openclaw 的 package.json
      let version = st.runtimeVersion ? 'v' + st.runtimeVersion : '—';
      try {
        const rv = await ipcRenderer.invoke('runtime-version');
        if (rv && rv.ok && rv.version) version = 'v' + rv.version;
      } catch (e) { /* 旧版主进程忽略 */ }
      text('ovVersion', version);
      text('ovSessions', String((st.sessions && st.sessions.count) ?? '—'));
      // 用户菜单里的版本号指客户端版本，运行时版本是另一个东西
      ipcRenderer.invoke('app-version').then((av) => {
        if (av && av.ok && av.version) text('popVersion', 'v' + av.version);
      }).catch(() => {});
      text('aboutVersionPill', version);
      const mainKey = (ag && ag.mainKey) || 'main';
      text('gwDefaultSession', `agent:${mainKey}:main`);
      const agent = ag && ag.agents && ag.agents[0];
      if (agent) {
        text('agModel', (agent.model && agent.model.primary) || '—');
        if (agent.workspace) text('setWorkDir', agent.workspace);
      }
      text('agEmbed', '由平台知识库配置');
      const token = await gatewayToken();
      pill($('#gwTokenState'), !!token, token ? '已配置' : '未配置');
      const nodeVersion = (typeof process !== 'undefined' && process.versions && process.versions.node) || '';
      text('gwInfra', nodeVersion ? `Node v${nodeVersion} · 端口 18789` : '端口 18789');

      // MCP 数量按配置实际统计，不要写死「已连接」
      try {
        const cfg = await gwRequestRetry('config.get', {}, 2);
        const raw = JSON.parse((cfg && cfg.raw) || '{}');
        const count = Object.keys((raw.mcp && raw.mcp.servers) || {}).length;
        text('gwMcp', count ? `${count} 个服务` : '未配置');
        pill($('#gwMcpPill'), count > 0, count ? '已配置' : '未配置');
      } catch (e) {
        text('gwMcp', '—');
      }
    } catch (e) {
      /* 网关未就绪时保持占位 */
    }
  }

  function markRuntimeReady() {
    if (runtimeReady) return;
    runtimeReady = true;
    enterRuntime('对话');
    loadRuntimeStats();
    loadChannelStatus();

    // 就绪后如果控制台还是空白页，主动载入一次（以前只在点会话时才设 src）
    const wv = $('#gatewayWebview');
    let blank = true;
    try {
      const u = wv && wv.getURL ? wv.getURL() : '';
      blank = !u || u === 'about:blank';
    } catch (e) { blank = true; }
    if (blank) {
      const key = resolveActiveSessionKey() || 'agent:main:main';
      setTimeout(() => navigateConsoleChat(key), 300);
    }
  }

  // 对话区的选中归属：新建任务态 or 某个具体会话



  /** 把控制台切到指定会话（/chat?session=<key>），失败整页跳转兜底 */
  /** 等待控制台就绪：启动后点得快时先等一会儿，而不是直接拒绝 */
  function waitConsoleReady(timeout) {
    return new Promise((resolve) => {
      const wv = $('#gatewayWebview');
      const started = Date.now();
      const tick = () => {
        if (consoleReady(wv)) return resolve(true);
        if (Date.now() - started > (timeout || 3000)) return resolve(false);
        setTimeout(tick, 200);
      };
      tick();
    });
  }

  /**
   * 切到指定会话。
   * 控制台是 SPA，history.pushState 只会改地址栏、不会换页面内容，
   * 之前靠检测 location.href 判断"切换成功"是错的，结果就是点了没反应。
   * 这里直接整页加载，保证一定切过去。
   */
  async function navigateConsoleChat(key) {
    const wv = $('#gatewayWebview');
    if (!wv) {
      toast('找不到控制台容器');
      return;
    }
    if (!consoleReady(wv)) {
      // 空白页 = 从来没加载过，下面直接整页打开；只有正在加载时才值得等
      let cur = '';
      try { cur = wv.getURL ? wv.getURL() : ''; } catch (e) { cur = ''; }
      const blank = !cur || cur === 'about:blank';
      if (!blank) {
        const ok = await waitConsoleReady(4000);
        if (!ok) {
          const flag = wv.__jzReady === undefined ? '状态未知' : String(wv.__jzReady);
          toast(`控制台未就绪（${flag} / ${cur}）`);
          return;
        }
      }
    }
    // 先让控制台自己切：它的侧栏项带 data-session-key，点一下走 SPA 内部路由，
    // 不用整页重载（重载一次 2~8 秒，这是切会话卡顿的主因）。
    let clicked = false;
    try {
      clicked = await wv.executeJavaScript(`(() => {
        try {
          const rows = Array.from(document.querySelectorAll('[data-session-key]'));
          const hit = rows.find((r) => r.getAttribute('data-session-key') === ${JSON.stringify(key)});
          if (!hit) return false;
          hit.click();
          return true;
        } catch (e) { return false; }
      })()`);
    } catch (e) { clicked = false; }

    if (clicked) {
      await sleep(600);
      let href = '';
      try { href = wv.getURL ? wv.getURL() : ''; } catch (e) { href = ''; }
      let ok = false;
      try { ok = decodeURIComponent(href || '').indexOf(key) !== -1; } catch (e) {
        ok = (href || '').indexOf(encodeURIComponent(key)) !== -1;
      }
      if (ok) return;   // 控制台自己切过去了
    }

    // 控制台没渲染该行（或点击无效）时兜底：整页加载。
    // session 参数要带引号，控制台按 JSON 字符串解析；裸 key 会被忽略并退回欢迎页。
    const target = `/chat?session=${encodeURIComponent('"' + key + '"')}`;
    const token = await gatewayToken();
    const hash = token ? `#token=${encodeURIComponent(token)}` : '';
    const base = typeof GATEWAY_URL === 'string' ? GATEWAY_URL : 'http://127.0.0.1:18789';
    try {
      wv.src = base + target + hash;
    } catch (e) {
      toast('无法打开该会话：' + (e.message || '未知错误'));
    }
  }

  /** 点最近会话：选中互斥 + 切到控制台对话页 */
  /** 点会话（所有会话页）：选中并切到控制台对话页 */
  function openSession(item) {
    if (!item) return;
    newSessionStamp += 1;
    draftMode = false;
    activeSessionKey = item.key;
    setNewSessionCurrent(false);
    // 记下来：Ctrl+R 重载渲染进程后，webview 重新加载时用它恢复
    store.set('lastSessionKey', item.key);
    enterRuntime('对话');
    navigateConsoleChat(item.key);
    markSideActive(item.key);
  }

  /* ==================== 侧栏（外壳自绘） ====================
     列表数据来自网关 sessions.list，不再读控制台的侧栏 DOM。
     选中态、删除按钮、运行中动画都按原型实现。
  ======================================================== */
  const SD_DEL_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 12h10l1-12"/></svg>';
  const SD_PIN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><path d="M12 17v5"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24z"/></svg>';
  const SD_RUN_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M12 3a9 9 0 1 0 9 9"/></svg>';

  function markSideActive(key) {
    $$('#sdRecent .sidebar-recent-session').forEach((row) => {
      row.classList.toggle('is-active', !!key && row.dataset.sessionKey === key);
    });
  }

  /**
   * 「新会话」按钮的当前态。
   * 草稿面板没有对应的会话行，把高亮落在入口按钮上。
   */
  let draftMode = false;

  function setNewSessionCurrent(on) {
    ['sdNew', 'sdNewTop'].forEach((id) => {
      const b = document.getElementById(id);
      if (b) b.classList.toggle('is-current', !!on);
    });
  }

  /** 当前是否停在草稿面板（点新会话之后的空白页） */
  function syncNewSessionCurrent() {
    setNewSessionCurrent(draftMode || !activeSessionKey || pendingSessions.has(activeSessionKey));
  }

  /** 控制台有时把 session key 用 JSON.stringify 写进地址栏，引号要去掉 */
  function cleanSessionKey(v) {
    let k = String(v || '');
    try { k = decodeURIComponent(k); } catch (e) { /* 保持原值 */ }
    return k.replace(/^"+|"+$/g, '').trim();
  }

  /**
   * 当前会话：主动点过就用它，否则从控制台地址栏读。
   * 启动时 activeSessionKey 是空的，不读地址栏就会所有行都不高亮。
   */
  let freshBoot = false;

  function resolveActiveSessionKey() {
    if (activeSessionKey) return activeSessionKey;
    const wv = $('#gatewayWebview');
    let href = '';
    try { href = wv && wv.getURL ? wv.getURL() : ''; } catch (e) { href = ''; }
    if (!href || href === 'about:blank') return '';
    const m = /[?&]session=([^&#]+)/.exec(href);
    if (m) {
      activeSessionKey = cleanSessionKey(m[1]);
      return activeSessionKey;
    }
    // 控制台停在对话页但地址没带 session：
    // 应用刚启动时按「新会话」处理，只有 Ctrl+R 重载才恢复上次会话
    if (/\/chat(\?|#|$)/.test(href)) {
      if (draftMode) return activeSessionKey;   // 草稿面板：不要兜底到任何已有会话
      const saved = freshBoot ? '' : store.get('lastSessionKey', '');
      if (saved) {
        activeSessionKey = saved;
        return activeSessionKey;
      }
      const main = (sideItems || []).find((it) => /^agent:[^:]+:main$/.test(it.key || ''));
      if (!freshBoot && main) activeSessionKey = main.key;
    }
    return activeSessionKey;
  }

  /** 侧栏用的相对时间：now / 12m / 3h / 5d */
  function shortAge(ts) {
    const t = Number(ts);
    if (!t) return '';
    const diff = Date.now() - t;
    if (diff < 0) return '刚刚';
    const min = Math.floor(diff / 60000);
    if (min < 1) return '刚刚';
    if (min < 60) return min + '分钟前';
    const h = Math.floor(min / 60);
    if (h < 24) return h + '小时前';
    const dt = new Date(t);
    const md = (dt.getMonth() + 1) + '月' + dt.getDate() + '日';
    if (dt.getFullYear() === new Date().getFullYear()) return md;
    return dt.getFullYear() + '年' + md;
  }

  /** 侧栏数据缓存：置顶时只移动节点，不重建整个列表 */
  let sideItems = [];
  let sideSortMode = store.get('sideSort', 'updated');

  function sideCompare(a, b) {
    const pin = Number(!!b.pinned) - Number(!!a.pinned);
    if (pin) return pin;
    if (sideSortMode === 'created') return (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0);
    if (sideSortMode === 'name') return sessionLabel(a).localeCompare(sessionLabel(b), 'zh');
    return (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0);
  }



  /** 自绘确认框：Electron 的原生 confirm 是系统弹窗，样式不统一 */
  function askConfirm(title, message, okText) {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'ask-mask';
      const box = document.createElement('div');
      box.className = 'ask-box';
      const t = document.createElement('div');
      t.className = 'ask-t';
      t.textContent = title;
      const m = document.createElement('div');
      m.className = 'ask-msg';
      m.textContent = message || '';
      const ft = document.createElement('div');
      ft.className = 'ask-ft';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'sbtn';
      cancel.textContent = '取消';
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'sbtn solid danger';
      ok.textContent = okText || '确定';
      ft.appendChild(cancel);
      ft.appendChild(ok);
      box.appendChild(t);
      if (message) box.appendChild(m);
      box.appendChild(ft);
      mask.appendChild(box);
      document.body.appendChild(mask);
      const close = (val) => { mask.remove(); resolve(val); };
      cancel.addEventListener('click', () => close(false));
      ok.addEventListener('click', () => close(true));
      mask.addEventListener('click', (e) => { if (e.target === mask) close(false); });
      document.addEventListener('keydown', function esc(e) {
        if (e.key === 'Escape') { document.removeEventListener('keydown', esc); close(false); }
      });
      setTimeout(() => ok.focus(), 30);
    });
  }

  /** Electron 里 window.prompt 不可用，自己画一个输入浮层 */
  function askText(title, def) {
    return new Promise((resolve) => {
      const mask = document.createElement('div');
      mask.className = 'ask-mask';
      const box = document.createElement('div');
      box.className = 'ask-box';
      const t = document.createElement('div');
      t.className = 'ask-t';
      t.textContent = title;
      const input = document.createElement('input');
      input.className = 'inp';
      input.value = def || '';
      const ft = document.createElement('div');
      ft.className = 'ask-ft';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'sbtn';
      cancel.textContent = '取消';
      const ok = document.createElement('button');
      ok.type = 'button';
      ok.className = 'sbtn solid';
      ok.textContent = '确定';
      ft.appendChild(cancel);
      ft.appendChild(ok);
      box.appendChild(t);
      box.appendChild(input);
      box.appendChild(ft);
      mask.appendChild(box);
      document.body.appendChild(mask);

      const close = (val) => {
        mask.remove();
        resolve(val);
      };
      cancel.addEventListener('click', () => close(null));
      ok.addEventListener('click', () => close(input.value));
      mask.addEventListener('click', (e) => { if (e.target === mask) close(null); });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') close(input.value);
        if (e.key === 'Escape') close(null);
      });
      setTimeout(() => { input.focus(); input.select(); }, 30);
    });
  }

  /** 会话右键菜单：置顶 / 重命名 / 复制标识 / 删除 */
  function closeSessionMenu() {
    document.querySelectorAll('.sidebar-session-menu, .sd-menu').forEach((m) => m.remove());
  }

  function copyText(t) {
    if (!t) return;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(t).then(() => toast('已复制'), () => toast('复制失败'));
    } else {
      toast('复制失败');
    }
  }

  /** 行内重命名：把标题换成输入框，失焦即保存 */
  function inlineRename(item, row) {
    // 主会话名称固定，任何入口都不允许改
    if (/^agent:[^:]+:main$/.test(item.key || '')) {
      toast('主会话名称固定为「助理」，不可修改');
      return;
    }
    if (!row) return;
    const nameEl = row.querySelector('.sd-name');
    if (!nameEl) return;
    const cur = nameEl.textContent || '';
    const input = document.createElement('input');
    input.className = 'sd-rename';
    input.value = cur;
    nameEl.replaceWith(input);
    input.focus();
    input.select();

    let done = false;
    const restore = () => {
      if (input.parentNode) input.replaceWith(nameEl);
    };
    const finish = async (save) => {
      if (done) return;
      done = true;
      const val = input.value.trim();
      if (!save || !val || val === cur) {
        restore();
        return;
      }
      // 网关严格校验，只接受 label；多传 displayName 会整条拒绝
      const params = { key: item.key, label: val };
      const agentId = item.agentId || agentIdOf(item.key);
      if (agentId) params.agentId = agentId;
      try {
        await gwRequestRetry('sessions.patch', params, 1);
        nameEl.textContent = val;
        item.displayName = val;
        sessionTitles[item.key] = val;
        restore();
        toast('已重命名');
      } catch (e) {
        toast('重命名失败：' + ((e && e.message) || '未知错误'));
        restore();
      }
    };

    input.addEventListener('blur', () => finish(true));
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        input.blur();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        finish(false);
      }
    });
  }



  const SD_MENU_ICONS = {
    pin: '<svg viewBox="0 0 24 24"><path d="M12 17v5"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24z"/></svg>',
    unread: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/></svg>',
    edit: '<svg viewBox="0 0 24 24"><path d="M4 20h4L19 9a2.1 2.1 0 0 0-3-3L5 17z"/></svg>',
    fork: '<svg viewBox="0 0 24 24"><rect x="8" y="3" width="12" height="14" rx="2"/><path d="M16 21H6a2 2 0 0 1-2-2V7"/></svg>',
    folder: '<svg viewBox="0 0 24 24"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
    archive: '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="4" rx="1"/><path d="M5 8v11h14V8"/><path d="M10 12h4"/></svg>',
    trash: '<svg viewBox="0 0 24 24"><path d="M4 7h16"/><path d="M9 7V5h6v2"/><path d="M6 7l1 12h10l1-12"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M5 12.5 10 17l9-10"/></svg>',
  };

  /** 原生：patchSession(e, { category })；分组名另存在本地，用于"新建分组"下拉 */
  async function moveToGroup(item, group) {
    const g = (group || '').trim();
    if (g) rememberSessionGroup(g);
    const ok = await patchSession(item, { category: g || null }, g ? `已移动到「${g}」` : '已移出分组');
    if (ok) {
      item.category = g || undefined;
      await loadSideSessions();
    }
  }

  /** 原生用本地存储记住自定义分组名 */
  function rememberSessionGroup(name) {
    const n = (name || '').trim();
    if (!n) return;
    const list = store.get('sessionGroups', []);
    if (!Array.isArray(list) || list.includes(n)) return;
    store.set('sessionGroups', [...list, n]);
  }

  function knownSessionGroups() {
    const local = store.get('sessionGroups', []);
    const fromItems = sideItems.map((s2) => s2.category).filter(Boolean);
    return Array.from(new Set([...(Array.isArray(local) ? local : []), ...fromItems]));
  }

  function showGroupMenu(x, y, item) {
    closeSessionMenu();
    const menu = document.createElement('div');
    menu.className = 'sidebar-session-menu';
    menu.setAttribute('role', 'menu');
    const groups = knownSessionGroups();
    const add = (label, done, fn) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sidebar-session-menu__item';
      b.setAttribute('role', 'menuitem');
      const ic = document.createElement('span');
      ic.className = 'sidebar-session-menu__icon';
      ic.innerHTML = done ? SD_MENU_ICONS.check : '';
      const tx = document.createElement('span');
      tx.className = 'sidebar-session-menu__text';
      tx.textContent = label;
      b.appendChild(ic);
      b.appendChild(tx);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSessionMenu();
        fn();
      });
      menu.appendChild(b);
    };
    add('未分组', !item.category, () => moveToGroup(item, ''));
    groups.forEach((g) => add(g, item.category === g, () => moveToGroup(item, g)));
    const sep = document.createElement('div');
    sep.className = 'sidebar-session-menu__separator';
    menu.appendChild(sep);
    add('新建分组…', false, async () => {
      const name = await askText('分组名称', '');
      if (!name || !name.trim()) return;
      await moveToGroup(item, name.trim());
    });
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
    setTimeout(() => {
      document.addEventListener('click', closeSessionMenu, { once: true });
      window.addEventListener('blur', closeSessionMenu, { once: true });
    }, 0);
  }

  /** 会话列表空白处右键：只放「新建分组」，给列表一个创建分类的入口 */
  function showListMenu(x, y) {
    closeSessionMenu();
    const menu = document.createElement('div');
    menu.className = 'sidebar-session-menu';
    menu.setAttribute('role', 'menu');

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sidebar-session-menu__item';
    b.setAttribute('role', 'menuitem');
    const ic = document.createElement('span');
    ic.className = 'sidebar-session-menu__icon';
    ic.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M12 5v14M5 12h14"/></svg>';
    const tx = document.createElement('span');
    tx.className = 'sidebar-session-menu__text';
    tx.textContent = '新建分组…';
    b.appendChild(ic);
    b.appendChild(tx);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      closeSessionMenu();
      createGroupFromPrompt();
    });
    menu.appendChild(b);

    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
    setTimeout(() => {
      document.addEventListener('click', closeSessionMenu, { once: true });
      window.addEventListener('blur', closeSessionMenu, { once: true });
    }, 0);
  }

  /** 侧栏菜单项与显隐配置 */
  const SIDE_MENU_ITEMS_DEFAULT = [
    { key: 'overview', name: '概览', fixed: true },
    { key: 'cron', name: '定时任务' },
    { key: 'skills', name: '技能' },
    { key: 'board', name: '工作台', soon: true },
    { key: 'usage', name: '用量', soon: true },
    { key: 'agents', name: '智能体', soon: true },
    { key: 'instances', name: '实例', soon: true },
    { key: 'nodes', name: '节点', soon: true },
    { key: 'plugins', name: '插件', soon: true },
    { key: 'activity', name: '活动', soon: true },
    { key: 'dreams', name: '梦境', soon: true },
  ];

  // 已接入的项按保存顺序还原，未接入的固定排在后面
  const SIDE_MENU_ITEMS = (() => {
    const ready = SIDE_MENU_ITEMS_DEFAULT.filter((m) => !m.soon);
    const soon = SIDE_MENU_ITEMS_DEFAULT.filter((m) => m.soon);
    const saved = store.get('sideMenuOrder', null);
    if (!Array.isArray(saved) || !saved.length) return ready.concat(soon);
    const map = new Map(ready.map((m) => [m.key, m]));
    const out = [];
    saved.forEach((k) => {
      if (map.has(k)) { out.push(map.get(k)); map.delete(k); }
    });
    map.forEach((m) => out.push(m));
    return out.concat(soon);
  })();

  const sideMenuReady = () => SIDE_MENU_ITEMS.filter((m) => !m.soon);
  const sideMenuSoon = () => SIDE_MENU_ITEMS.filter((m) => m.soon);

  function sideMenuCfg() {
    const saved = store.get('sideMenu', null) || {};
    const cfg = {};
    SIDE_MENU_ITEMS.forEach((it) => {
      // 未接入的功能不记忆开关，永远关闭
      cfg[it.key] = it.soon ? false : (typeof saved[it.key] === 'boolean' ? saved[it.key] : true);
    });
    return cfg;
  }

  function applySideMenu() {
    const cfg = sideMenuCfg();
    const box = document.querySelector('#sdNav .nav-section__items');
    const pairs = SIDE_MENU_ITEMS
      .map((it) => ({ it, btn: document.querySelector('#sdNav .nav-item[data-view="' + it.key + '"]') }))
      .filter((x) => x.btn);
    pairs.forEach(({ it, btn }) => { btn.style.display = cfg[it.key] ? '' : 'none'; });
    if (!box) return;
    // 按当前顺序排节点，其余（自定义菜单入口）保持在末尾
    const others = Array.from(box.children).filter((el) => !el.dataset.view);
    pairs.forEach(({ btn }) => box.appendChild(btn));
    others.forEach((el) => box.appendChild(el));
  }

  /** 「自定义菜单」面板：拖动时实时预览新顺序，松手才落地 */
  function openSideMenuPanel() {
    const cfg = sideMenuCfg();
    const ready = sideMenuReady().slice();
    const soon = sideMenuSoon();

    const mask = document.createElement('div');
    mask.className = 'ask-mask';
    const panel = document.createElement('div');
    panel.className = 'sm-panel';

    const hd = document.createElement('div');
    hd.className = 'sm-hd';
    const title = document.createElement('b');
    title.textContent = '自定义菜单';
    const x = document.createElement('button');
    x.type = 'button';
    x.className = 'sm-x';
    x.textContent = '×';
    hd.appendChild(title);
    hd.appendChild(x);

    const body = document.createElement('div');
    body.className = 'sm-body';

    const rowOf = new Map();
    const appliedDy = new Map();

    function buildRow(it) {
      const row = document.createElement('div');
      row.className = 'sm-row' + (it.soon ? ' sm-row--soon' : '');
      row.dataset.key = it.key;
      row.draggable = !it.soon;
      rowOf.set(it.key, row);

      const handle = document.createElement('span');
      handle.className = 'sm-grip' + (it.soon ? ' sm-grip--pad' : '');
      if (!it.soon) handle.textContent = '⋮⋮';
      row.appendChild(handle);

      const nm = document.createElement('span');
      nm.className = 'sm-row__name';
      nm.textContent = it.name;
      if (it.soon) {
        const tag = document.createElement('span');
        tag.className = 'sm-soon';
        tag.textContent = '即将支持';
        nm.appendChild(tag);
      }
      row.appendChild(nm);

      const sw = document.createElement('button');
      sw.type = 'button';
      const on = !it.soon && !!cfg[it.key];
      sw.className = 'switch' + (on ? ' on' : '');
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', on ? 'true' : 'false');
      if (it.soon) {
        // 未接入的功能：开关固定关闭，不可点
        sw.disabled = true;
        sw.title = '功能上线后开放';
      }
      sw.addEventListener('click', (e) => {
        e.stopPropagation();
        if (it.soon) return;
        if (it.fixed) {
          toast('主入口不可隐藏');
          return;
        }
        const next = !sw.classList.contains('on');
        sw.classList.toggle('on', next);
        sw.setAttribute('aria-checked', next ? 'true' : 'false');
        const conf = sideMenuCfg();
        conf[it.key] = next;
        store.set('sideMenu', conf);
        applySideMenu();
      });
      row.appendChild(sw);

      if (!it.soon) {
        row.addEventListener('dragstart', (e) => {
          dragKey = it.key;
          dragFrom = ready.findIndex((m) => m.key === it.key);
          lastNew = dragFrom;
          ready.forEach((m) => {
            const r = rowOf.get(m.key);
            if (r) r.classList.add('sm-shift');
          });
          row.classList.add('dragging');
          try {
            e.dataTransfer.effectAllowed = 'move';
            e.dataTransfer.setData('text/plain', it.key);
          } catch (err) { /* ignore */ }
        });
        row.addEventListener('dragend', () => {
          row.classList.remove('dragging');
          ready.forEach((m) => {
            const r = rowOf.get(m.key);
            if (r) {
              r.classList.remove('sm-shift');
              r.style.transform = '';
            }
          });
          appliedDy.clear();
          dragKey = '';
          dragFrom = -1;
          lastNew = -1;
        });
      }
      return row;
    }

    let dragKey = '';
    let dragFrom = -1;
    let lastNew = -1;

    const g1 = document.createElement('div');
    g1.className = 'sm-group';
    g1.textContent = '一级菜单';
    body.appendChild(g1);
    ready.forEach((it) => body.appendChild(buildRow(it)));

    let g2 = null;
    if (soon.length) {
      g2 = document.createElement('div');
      g2.className = 'sm-group sm-group--soon';
      g2.textContent = '即将支持';
      body.appendChild(g2);
      soon.forEach((it) => body.appendChild(buildRow(it)));
    }

    /** 行间距（含 margin），用于计算让位距离 */
    function stride() {
      const rows = ready.map((m) => rowOf.get(m.key)).filter(Boolean);
      if (rows.length > 1) return rows[1].offsetTop - rows[0].offsetTop;
      return rows[0] ? rows[0].offsetHeight + 6 : 48;
    }

    /** 按目标位置预览：其他行让位，被拖行留在原位（跟着鼠标的是系统拖影） */
    function paintPreview(newIdx) {
      const st = stride();
      const order = ready.map((m) => m.key);
      order.splice(dragFrom, 1);
      order.splice(newIdx, 0, dragKey);
      ready.forEach((m, i) => {
        const r = rowOf.get(m.key);
        if (!r || m.key === dragKey) return;
        const ni = order.indexOf(m.key);
        const dy = (ni - i) * st;
        appliedDy.set(m.key, dy);
        r.style.transform = dy ? 'translateY(' + dy + 'px)' : '';
      });
    }

    body.addEventListener('dragover', (e) => {
      if (!dragKey) return;
      e.preventDefault();

      const br = body.getBoundingClientRect();
      // 靠近上下边缘时自动滚动
      if (e.clientY < br.top + 26) body.scrollTop -= 12;
      else if (e.clientY > br.bottom - 26) body.scrollTop += 12;

      // 用「当前位置 - 已应用的位移」还原原始几何，避免被自己的 transform 干扰
      let slot = ready.length;
      for (let i = 0; i < ready.length; i++) {
        const r = rowOf.get(ready[i].key);
        if (!r) continue;
        const rect = r.getBoundingClientRect();
        const baseTop = rect.top - (appliedDy.get(ready[i].key) || 0);
        if (e.clientY < baseTop + rect.height / 2) { slot = i; break; }
      }
      let ni = slot > dragFrom ? slot - 1 : slot;
      ni = Math.max(0, Math.min(ready.length - 1, ni));
      if (ni !== lastNew) {
        lastNew = ni;
        paintPreview(ni);
      }
    });

    body.addEventListener('drop', (e) => {
      if (!dragKey) return;
      e.preventDefault();
      const ni = lastNew >= 0 ? lastNew : dragFrom;
      if (ni !== dragFrom) {
        const moved = ready.splice(dragFrom, 1)[0];
        ready.splice(ni, 0, moved);
        // 重组主表：已接入按新顺序，未接入保持在后
        const map = new Map(SIDE_MENU_ITEMS.map((m) => [m.key, m]));
        const head = ready.map((m) => m.key);
        SIDE_MENU_ITEMS.length = 0;
        head.forEach((k) => { if (map.has(k)) SIDE_MENU_ITEMS.push(map.get(k)); });
        soon.forEach((m) => SIDE_MENU_ITEMS.push(m));
        store.set('sideMenuOrder', head);

        // DOM 落地：按新顺序重排，清掉预览位移
        head.forEach((k) => {
          const r = rowOf.get(k);
          if (!r) return;
          r.classList.remove('sm-shift');
          r.style.transform = '';
          body.insertBefore(r, g2 || null);
        });
        applySideMenu();
      }
      // 被拖行可能因为 DOM 重排收不到 dragend，这里一并清掉
      const dragged = rowOf.get(dragKey);
      if (dragged) dragged.classList.remove('dragging');
      ready.forEach((m) => {
        const r = rowOf.get(m.key);
        if (r) r.classList.remove('sm-shift');
      });
      appliedDy.clear();
      dragKey = '';
      dragFrom = -1;
      lastNew = -1;
    });

    panel.appendChild(hd);
    panel.appendChild(body);
    mask.appendChild(panel);
    document.body.appendChild(mask);

    const close = () => mask.remove();
    x.addEventListener('click', close);
    mask.addEventListener('click', (e) => { if (e.target === mask) close(); });
  }

  function showMoreMenu(x, y) {
    closeSessionMenu();
    const menu = document.createElement('div');
    menu.className = 'sidebar-session-menu';
    menu.setAttribute('role', 'menu');
    const items = [
      ['概览', () => showView('overview')],
      ['定时任务', () => showView('tasks')],
      ['技能', () => showView('skills')],
      ['日志', () => openSettings('logs')],
      ['设置', () => openSettings('general')],
    ];
    items.forEach(([label, fn]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sidebar-session-menu__item';
      b.setAttribute('role', 'menuitem');
      const tx = document.createElement('span');
      tx.className = 'sidebar-session-menu__text';
      tx.textContent = label;
      b.appendChild(tx);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSessionMenu();
        fn();
      });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.max(8, y - r.height - 6) + 'px';
    setTimeout(() => {
      document.addEventListener('click', closeSessionMenu, { once: true });
      window.addEventListener('blur', closeSessionMenu, { once: true });
    }, 0);
  }

  function showSortMenu(x, y) {
    closeSessionMenu();
    const menu = document.createElement('div');
    menu.className = 'sidebar-session-menu';
    menu.setAttribute('role', 'menu');
    const opts = [['updated', '按更新时间'], ['created', '按创建时间'], ['name', '按名称']];
    opts.forEach(([k, label]) => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sidebar-session-menu__item';
      b.setAttribute('role', 'menuitem');
      const ic = document.createElement('span');
      ic.className = 'sidebar-session-menu__icon';
      ic.innerHTML = sideSortMode === k ? SD_MENU_ICONS.check : '';
      const tx = document.createElement('span');
      tx.className = 'sidebar-session-menu__text';
      tx.textContent = label;
      b.appendChild(ic);
      b.appendChild(tx);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSessionMenu();
        sideSortMode = k;
        store.set('sideSort', k);
        loadSideSessions();
      });
      menu.appendChild(b);
    });
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
    setTimeout(() => {
      document.addEventListener('click', closeSessionMenu, { once: true });
      window.addEventListener('blur', closeSessionMenu, { once: true });
    }, 0);
  }

  function showSessionMenu(x, y, item, row) {
    closeSessionMenu();
    const isMain = /^agent:[^:]+:main$/.test(item.key || '');
    const menu = document.createElement('div');
    menu.className = 'sidebar-session-menu';
    menu.setAttribute('role', 'menu');

    const add = (label, iconKey, opts, fn) => {
      const o = opts || {};
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sidebar-session-menu__item' + (o.danger ? ' sidebar-session-menu__item--destructive' : '');
      b.setAttribute('role', 'menuitem');
      if (o.disabled) {
        b.disabled = true;
        b.title = o.hint || '';
      }
      const ic = document.createElement('span');
      ic.className = 'sidebar-session-menu__icon';
      ic.innerHTML = SD_MENU_ICONS[iconKey] || '';
      const tx = document.createElement('span');
      tx.className = 'sidebar-session-menu__text';
      tx.textContent = label;
      b.appendChild(ic);
      b.appendChild(tx);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        if (o.disabled) return;
        closeSessionMenu();
        fn();
      });
      menu.appendChild(b);
    };

    add(item.pinned ? '取消置顶' : '置顶会话', 'pin', {}, () => toggleSidePin(item));
    add(item.unread ? '标记为已读' : '标记为未读', 'unread', {}, () => markSideUnread(item));
    if (!isMain) add('重命名…', 'edit', {}, () => inlineRename(item, row));
    add('Fork 会话', 'fork', {}, () => forkSideSession(item));
    add('移动到分组', 'folder', {}, () => showGroupMenu(x, y + 36, item));

    const sep = document.createElement('div');
    sep.className = 'sidebar-session-menu__separator';
    menu.appendChild(sep);

    add('归档会话', 'archive', {}, () => archiveSideSession(item));
    if (!isMain) add('删除会话', 'trash', { danger: true }, () => deleteSideSession(item, row));

    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
    setTimeout(() => {
      document.addEventListener('click', closeSessionMenu, { once: true });
      document.addEventListener('contextmenu', closeSessionMenu, { once: true });
      window.addEventListener('blur', closeSessionMenu, { once: true });
    }, 0);
  }

  async function patchSession(item, patch, okText) {
    const params = { key: item.key, ...patch };
    const agentId = item.agentId || agentIdOf(item.key);
    if (agentId) params.agentId = agentId;
    try {
      await gwRequestRetry('sessions.patch', params, 1);
      if (okText) toast(okText);
      return true;
    } catch (e) {
      toast('操作失败：' + ((e && e.message) || '未知错误'));
      return false;
    }
  }

  async function markSideUnread(item) {
    if (await patchSession(item, { unread: true }, '已标记为未读')) {
      const row = document.querySelector(`#sdRecent .sidebar-recent-session[data-session-key="${CSS.escape(item.key)}"]`);
      row?.classList.add('is-unread');
    }
  }

  async function archiveSideSession(item) {
    if (await patchSession(item, { archived: true }, '已归档')) {
      await loadSideSessions();
    }
  }

  async function forkSideSession(item) {
    try {
      // 原生参数：{ parentSessionKey, fork: true, agentId }
      const params = { parentSessionKey: item.key, fork: true };
      const agentId = item.agentId || agentIdOf(item.key);
      if (agentId) params.agentId = agentId;
      const r = await gwRequestRetry('sessions.create', params, 1);
      const key = (r && (r.key || (r.session && r.session.key))) || '';
      await loadSideSessions();
      if (key) openSession({ key });
      else toast('已 Fork');
    } catch (e) {
      toast('Fork 失败：' + ((e && e.message) || '未知错误'));
    }
  }

  /** 会话行：标题 + 相对时间，hover 出操作，主会话不提供删除 */
  function sideRow(item) {
    const isMain = /^agent:[^:]+:main$/.test(item.key || '');
    const label = isMain ? '助理' : sessionLabel(item);
    const row = document.createElement('div');
    row.className = 'sidebar-recent-session';
    if (isMain) row.classList.add('is-main');
    if (item.pinned) row.classList.add('is-pinned');
    if (item.key === activeSessionKey) row.classList.add('is-active');
    row.dataset.sessionKey = item.key || '';

    const link = document.createElement('a');
    link.className = 'sd-link';
    link.href = `/chat?session=${encodeURIComponent(item.key || '')}`;
    link.title = label + (item.key ? '\n' + item.key : '');

    if (isMain) {
      const badge = document.createElement('span');
      badge.className = 'sd-main-badge';
      badge.textContent = '主';
      link.appendChild(badge);
    }

    const name = document.createElement('span');
    name.className = 'sd-name';
    name.textContent = label;
    link.appendChild(name);

    const time = document.createElement('span');
    time.className = 'sd-time';
    // 会话正在进行时用转圈代替时间，一眼看出还在跑
    const running = isSessionRunning(item);
    if (running) {
      time.classList.add('sd-running');
      time.title = '正在会话中';
      time.innerHTML = SD_RUN_ICON;
    } else {
      time.textContent = shortAge(item.updatedAt);
    }
    link.appendChild(time);

    link.addEventListener('click', (e) => {
      e.preventDefault();
      markSideActive(item.key);
      openSession(item);
    });
    row.appendChild(link);

    const acts = document.createElement('span');
    acts.className = 'sd-acts';

    const pin = document.createElement('button');
    pin.type = 'button';
    pin.className = 'sd-act sd-act--pin' + (item.pinned ? ' is-on' : '');
    pin.title = item.pinned ? '取消置顶' : '置顶会话';
    pin.innerHTML = SD_PIN_ICON;
    pin.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      toggleSidePin(item);
    });
    acts.appendChild(pin);

    const more = document.createElement('button');
    more.type = 'button';
    more.className = 'sd-act';
    more.title = '更多操作';
    more.innerHTML = '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="5" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="19" cy="12" r="1.6"/></svg>';
    more.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const r = more.getBoundingClientRect();
      showSessionMenu(r.left, r.bottom + 4, item, row);
    });
    acts.appendChild(more);

    if (!isMain) {
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'sd-act is-danger';
      del.title = '删除会话';
      del.innerHTML = SD_DEL_ICON;
      del.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        deleteSideSession(item, row);
      });
      acts.appendChild(del);
    }

    row.appendChild(acts);
    row.addEventListener('contextmenu', (e) => {
      e.preventDefault();
      e.stopPropagation();
      showSessionMenu(e.clientX, e.clientY, item, row);
    });
    return row;
  }

  /** 从会话 key 里取 agentId：agent:<agentId>:<session> */
  function agentIdOf(key) {
    const m = /^agent:([^:]+):/.exec(key || '');
    return m ? m[1] : '';
  }

  async function toggleSidePin(item) {
    if (!item.key) return;
    const params = { key: item.key, pinned: !item.pinned };
    const agentId = item.agentId || agentIdOf(item.key);
    if (agentId) params.agentId = agentId;
    try {
      await gwRequestRetry('sessions.patch', params, 1);
      item.pinned = !item.pinned;
      // 只更新按钮和节点顺序，不重建整个列表，否则会整表闪一下
      const row = document.querySelector(`#sdRecent .sidebar-recent-session[data-session-key="${CSS.escape(item.key)}"]`);
      const pinBtn = row && row.querySelector('.sd-act');
      if (pinBtn) {
        pinBtn.classList.toggle('is-on', !!item.pinned);
        pinBtn.title = item.pinned ? '取消置顶' : '置顶会话';
      }
      renderSideList(sideItems);
      store.set('sessionsCache', sideItems.slice(0, 50));
    } catch (e) {
      const msg = (e && (e.message || e.error)) || '未知错误';
      toast('置顶失败：' + msg);
    }
  }

  /** 先用上次的会话列表渲染一遍，网关就绪后再静默刷新，避免启动时侧栏空一片 */
  function renderCachedSessions() {
    const box = $('#sdRecent');
    if (!box) return;
    const list = store.get('sessionsCache', []);
    if (!Array.isArray(list) || !list.length) return;
    try {
      box.innerHTML = '';
      list.forEach((s) => box.appendChild(sideRow(s)));
      markSideActive(activeSessionKey);
    } catch (e) { /* 缓存坏了就等真实数据 */ }
  }

  /** 组标题：置顶单独一组，其余按 category 分组，未命名组放最后 */
  function sideGroupHead(name, count, category) {
    const d = document.createElement('div');
    d.className = 'sd-group';
    const n = document.createElement('span');
    n.className = 'n';
    n.textContent = name;
    const c = document.createElement('span');
    c.className = 'c';
    c.textContent = String(count);
    d.appendChild(n);
    d.appendChild(c);
    if (category !== null) {
      d.title = '右键管理分组';
      d.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        e.stopPropagation();
        showGroupActions(e.clientX, e.clientY, category);
      });
    }
    return d;
  }

  /** 按置顶 / 分组规则算展示顺序，渲染和 diff 都用它 */
  function sideOrdered(items) {
    const pinned = items.filter((i) => i.pinned);
    const rest = items.filter((i) => !i.pinned);
    const groups = new Map();
    rest.forEach((i) => {
      const k = i.category || '';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(i);
    });
    const named = [...groups.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh'));
    const out = [...pinned];
    named.forEach((k) => out.push(...groups.get(k)));
    out.push(...(groups.get('') || []));
    return out;
  }

  /** 会话是否正在跑：hasActiveRun 为主，最近 10 秒有更新也算（cron 任务刚入队时字段还没翻） */
  function isSessionRunning(item) {
    if (!item) return false;
    if (item.hasActiveRun || item.activeRun || item.running) return true;
    const t = item.updatedAt || 0;
    return t > 0 && Date.now() - t < 10000;
  }

  /** 结构没变时只更新行内容，避免整表重建导致闪烁、丢 hover */
  function updateSideRow(el, item) {
    if (!el) return;
    const label = sessionLabel(item);
    const name = el.querySelector('.sd-name');
    if (name && name.textContent !== label) name.textContent = label;

    const time = el.querySelector('.sd-time');
    if (time) {
      const running = isSessionRunning(item);
      if (running) {
        if (!time.classList.contains('sd-running')) {
          time.classList.add('sd-running');
          time.title = '正在会话中';
          time.innerHTML = SD_RUN_ICON;
        }
      } else {
        if (time.classList.contains('sd-running')) {
          time.classList.remove('sd-running');
          time.removeAttribute('title');
        }
        const t = shortAge(item.updatedAt);
        if (time.textContent !== t) time.textContent = t;
      }
    }

    el.classList.toggle('is-pinned', !!item.pinned);
    el.classList.toggle('is-unread', !!item.unread);
    const pinBtn = el.querySelector('.sd-act--pin');
    if (pinBtn) {
      pinBtn.classList.toggle('is-on', !!item.pinned);
      pinBtn.title = item.pinned ? '取消置顶' : '置顶会话';
    }
  }

  function renderSideList(items) {
    const box = $('#sdRecent');
    if (!box) return;

    // 顺序没变就走增量更新：只改时间/标题/状态，不重建 DOM
    const ordered = sideOrdered(items);
    const domRows = Array.from(box.querySelectorAll('.sidebar-recent-session'));
    const domKeys = domRows.map((el) => el.dataset.sessionKey || '');
    const wantKeys = ordered.map((i) => i.key || '');
    const sameStructure = domKeys.length === wantKeys.length
      && domKeys.every((k, idx) => k === wantKeys[idx]);
    if (sameStructure && ordered.length) {
      const byKey = new Map();
      domRows.forEach((el) => byKey.set(el.dataset.sessionKey || '', el));
      ordered.forEach((item) => updateSideRow(byKey.get(item.key || ''), item));
      return;
    }

    box.innerHTML = '';
    const pinned = items.filter((i) => i.pinned);
    const rest = items.filter((i) => !i.pinned);
    if (pinned.length) {
      box.appendChild(sideGroupHead('置顶', pinned.length, null));
      pinned.forEach((i) => box.appendChild(sideRow(i)));
    }
    const groups = new Map();
    rest.forEach((i) => {
      const k = i.category || '';
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(i);
    });
    const named = [...groups.keys()].filter(Boolean).sort((a, b) => a.localeCompare(b, 'zh'));
    named.forEach((k) => {
      box.appendChild(sideGroupHead(k, groups.get(k).length, k));
      groups.get(k).forEach((i) => box.appendChild(sideRow(i)));
    });
    const plain = groups.get('') || [];
    if (plain.length) {
      if (named.length) box.appendChild(sideGroupHead('未分组', plain.length, ''));
      plain.forEach((i) => box.appendChild(sideRow(i)));
    }
    if (!items.length) {
      box.innerHTML = '<div class="sd-empty">还没有会话</div>';
    }
  }

  /** 组标题右键：重命名 / 删除分组 */
  function showGroupActions(x, y, category) {
    closeSessionMenu();
    const menu = document.createElement('div');
    menu.className = 'sidebar-session-menu';
    menu.setAttribute('role', 'menu');
    const add = (label, iconKey, opts, fn) => {
      const o = opts || {};
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'sidebar-session-menu__item' + (o.danger ? ' sidebar-session-menu__item--destructive' : '');
      b.setAttribute('role', 'menuitem');
      const ic = document.createElement('span');
      ic.className = 'sidebar-session-menu__icon';
      ic.innerHTML = SD_MENU_ICONS[iconKey] || '';
      const tx = document.createElement('span');
      tx.className = 'sidebar-session-menu__text';
      tx.textContent = label;
      b.appendChild(ic);
      b.appendChild(tx);
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        closeSessionMenu();
        fn();
      });
      menu.appendChild(b);
    };
    if (category) {
      add('重命名分组…', 'edit', {}, () => renameGroup(category));
      add('删除分组', 'trash', { danger: true }, () => deleteGroup(category));
    } else {
      add('新建分组…', 'folder', {}, () => createGroupFromPrompt());
    }
    document.body.appendChild(menu);
    const r = menu.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - r.width - 8) + 'px';
    menu.style.top = Math.min(y, window.innerHeight - r.height - 8) + 'px';
    setTimeout(() => {
      document.addEventListener('click', closeSessionMenu, { once: true });
      window.addEventListener('blur', closeSessionMenu, { once: true });
    }, 0);
  }

  async function renameGroup(oldName) {
    const next = await askText('重命名分组', oldName);
    if (next === null) return;
    const name = next.trim();
    if (!name || name === oldName) return;
    const targets = sideItems.filter((it) => (it.category || '') === oldName);
    for (const it of targets) {
      await patchSession(it, { category: name }, '');
    }
    const list = store.get('sessionGroups', []);
    store.set('sessionGroups', (Array.isArray(list) ? list : []).map((g) => (g === oldName ? name : g)));
    toast('分组已重命名');
    await loadSideSessions();
  }

  async function deleteGroup(name) {
    if (!name) return;
    if (!window.confirm(`删除分组「${name}」？组内会话不会被删除，会回到未分组。`)) return;
    const targets = sideItems.filter((it) => (it.category || '') === name);
    for (const it of targets) {
      await patchSession(it, { category: null }, '');
    }
    const list = store.get('sessionGroups', []);
    store.set('sessionGroups', (Array.isArray(list) ? list : []).filter((g) => g !== name));
    toast('分组已删除');
    await loadSideSessions();
  }

  async function createGroupFromPrompt() {
    const name = await askText('分组名称', '');
    if (!name || !name.trim()) return;
    rememberSessionGroup(name.trim());
    await loadSideSessions();
    toast('分组已创建，右键会话可移入');
  }

  let sideSessionRetry = 0;
  let sideRunTimer = null;

  let sideLoading = false;
  let sideTitleSig = '';

  async function loadSideSessions() {
    const box = $('#sdRecent');
    if (!box) return;
    // 轮询和手动刷新可能撞在一起，同一时刻只跑一次
    if (sideLoading) return;
    sideLoading = true;
    try {
      const r = await gwRequestRetry('sessions.list', { limit: 50 });
      sideSessionRetry = 0;
      const raw = ((r && r.sessions) || []).filter((x) => x && x.archived !== true);
      // 标题靠扫 transcript 得来，只在会话增删或更新时间变化时重读，别每次刷新全量扫
      const sig = raw.map((x) => (x.key || '') + '@' + (x.updatedAt || 0)).join('|');
      if (sig !== sideTitleSig) {
        sideTitleSig = sig;
        await loadSessionTitles(true);
      }
      // 重载后仍停在某个还没发消息的新会话里：继续把它当空会话，别让它出现在列表
      const lastKey = store.get('lastSessionKey', '');
      if (lastKey && /dashboard/.test(lastKey) && !sessionTitles[lastKey]
        && raw.some((x) => x.key === lastKey)) {
        pendingSessions.add(lastKey);
      }
      const items = raw.filter((x) => {
        // 刚建的空会话先不显示，等首条消息写完（标题出现）再放出来
        if (pendingSessions.has(x.key) && !sessionTitles[x.key]) return false;
        return true;
      });
      if (!items.length) {
        box.innerHTML = '<div class="sd-empty">还没有会话</div>';
        syncNewSessionCurrent();
        return;
      }
      // 置顶优先，其余按更新时间倒序
      items.sort(sideCompare);
      sideItems = items;
      renderSideList(items);
      // 菜单页显示时不高亮任何会话，否则会和菜单选中打架
      const inMenu = !!($('#viewsLayer') && $('#viewsLayer').classList.contains('show'));
      markSideActive(inMenu ? '' : resolveActiveSessionKey());
      // 没有会话，或者当前停在一个还没进列表的新会话里：高亮「新会话」入口
      syncNewSessionCurrent();
      // 有会话正在跑就加快刷新，让时间位尽快切成转圈
      if (sideRunTimer) clearTimeout(sideRunTimer);
      if (items.some((it) => it.hasActiveRun || it.activeRun || it.running)) {
        sideRunTimer = setTimeout(() => { loadSideSessions().catch(() => {}); }, 2500);
      }
      store.set('sessionsCache', items.slice(0, 50));
    } catch (e) {
      // 启动阶段网关本来就没起来，这里不要用错误文案盖掉缓存内容，隔一会儿再试
      if (!box.querySelector('.sidebar-recent-session')) {
        box.innerHTML = '<div class="sd-empty">等待运行时启动…</div>';
      }
      if (sideSessionRetry < 20) {
        sideSessionRetry += 1;
        setTimeout(() => loadSideSessions(), 3000);
      }
    } finally {
      sideLoading = false;
    }
  }

  async function deleteSideSession(item, row) {
    const key = item.key;
    if (!key) return;
    const name = sessionLabel(item);
    const delConfirm = await askConfirm('删除会话', `「${name}」的会话记录和对话内容会一并删除，不可恢复。`, '删除');
    if (!delConfirm) return;
    // 参数对齐原生侧栏：{ key, agentId?, deleteTranscript }
    const params = { key, deleteTranscript: true };
    if (item.agentId) params.agentId = item.agentId;
    try {
      await gwRequestRetry('sessions.delete', params, 1);
      // 先从列表里摘掉，等网关回调再刷会有明显延迟
      if (row && row.parentNode) row.remove();
      sideItems = (sideItems || []).filter((x) => x.key !== key);
      const cached = store.get('sessionsCache', []);
      if (Array.isArray(cached)) store.set('sessionsCache', cached.filter((x) => x.key !== key));
      toast('已删除');
      loadSideSessions();
      return;
    } catch (e) {
      const msg = (e && (e.message || e.error)) || '未知错误';
      toast('删除失败：' + msg);
      return;
    }
    row.remove();
    if (key === activeSessionKey) {
      activeSessionKey = '';
      newSideSession();
    }
    toast('会话已删除');
  }

  /**
   * 新会话 = 控制台的草稿面板。
   * 不在网关里提前建记录，真正的会话由控制台在用户发出第一条消息时创建，
   * 列表和标题随之补齐。
   */
  let newSessionStamp = 0;
  /** 有消息之前不进侧栏的会话（历史上可能残留的空会话） */
  const pendingSessions = new Set();

  /** 轮询刚建的空会话是否已经有内容：控制台发消息后才写 transcript，写完就把列表项放出来 */
  async function watchPendingSession(key) {
    const started = Date.now();
    const tick = async () => {
      if (!pendingSessions.has(key)) return;
      if (Date.now() - started > 120000) return;
      await loadSessionTitles(true);
      if (sessionTitles[key]) {
        pendingSessions.delete(key);
        if (store.get('draftSessionKey', '') === key) store.set('draftSessionKey', '');
        syncNewSessionCurrent();
        await loadSideSessions();
        markSideActive(activeSessionKey);
        return;
      }
      setTimeout(tick, 1200);
    };
    setTimeout(tick, 800);
  }

  async function newSideSession() {
    const wv = $('#gatewayWebview');
    if (!consoleReady(wv)) {
      toast('控制台未就绪');
      return;
    }
    newSessionStamp += 1;
    enterRuntime('对话');
    draftMode = false;

    // 已经有一个没发过消息的空会话时直接回去，避免连点堆出一堆空记录
    const keep = store.get('draftSessionKey', '');
    if (keep && !sessionTitles[keep]) {
      const alive = pendingSessions.has(keep) || (sideItems || []).some((it) => it.key === keep);
      if (alive) {
        pendingSessions.add(keep);
        activeSessionKey = keep;
        store.set('lastSessionKey', keep);
        markSideActive(keep);
        syncNewSessionCurrent();
        navigateConsoleChat(keep);
        watchPendingSession(keep);
        return;
      }
      store.set('draftSessionKey', '');
    }

    // 建一个独立会话再切过去。
    // 不能只加载 /chat：控制台会把它当成主会话（地址栏会被写回 agent:*:main），
    // 发消息也会发进主会话，等于没有新建。
    let key = '';
    let errMsg = '';
    try {
      const params = { agentId: agentIdOf(activeSessionKey) || 'main' };
      const r = await gwRequestRetry('sessions.create', params, 1);
      key = typeof r === 'string'
        ? r
        : (r && (r.key || r.sessionKey || (r.session && r.session.key))) || '';
    } catch (e) {
      errMsg = (e && (e.message || e.error)) || '';
      key = '';
    }
    if (!key) {
      toast('新建会话失败：' + (errMsg || '网关没有返回会话标识'));
      return;
    }

    // 还没发消息，先不进侧栏；标题出现后再放出来
    store.set('draftSessionKey', key);
    pendingSessions.add(key);
    activeSessionKey = key;
    store.set('lastSessionKey', key);
    markSideActive(key);
    syncNewSessionCurrent();
    navigateConsoleChat(key);
    watchPendingSession(key);
  }

  /* 控制台换肤样式：优先读同目录 console-skin.css
     （正式生效的是烘焙进 dist 的副本，这里是升级后未重启时的兜底注入） */
  let consoleSkinCss = '';

  function loadConsoleSkin() {
    if (consoleSkinCss) return consoleSkinCss;
    try {
      const fs = require('fs');
      const path = require('path');
      consoleSkinCss = fs.readFileSync(path.join(__dirname, 'console-skin.css'), 'utf8');
    } catch (e) {
      consoleSkinCss = '';
    }
    return consoleSkinCss;
  }

  function injectNavCss(webview) {
    if (!webview || typeof webview.insertCSS !== 'function') return;
    if (!webview.__jzReady) return;
    const css = loadConsoleSkin();
    if (!css) return;
    try {
      const p = webview.insertCSS(css);
      if (p && typeof p.catch === 'function') {
        p.catch((e) => console.warn('[ui] 注入样式失败', e));
      }
    } catch (e) {
      console.warn('[ui] 注入样式失败', e);
    }
  }

  /* ==================== 改造原生侧栏（不另插一套） ====================
     .sidebar-brand__logo / __title   品牌
     .sidebar-footer-bar              底栏：设置、文档、配对、主题
     只改这些原生节点的内容与行为，点击通过 jzai:// 回传外壳。
  ================================================================ */
  let brandLogoData = '';
  /** 控制台里把 Assistant 头像换成荐智 logo、名称换成中文 */
  /** 平台用户名：/api/cw/user/profile 的 username */
  let profileName = '';

  async function loadProfileName() {
    try {
      const r = await ipcRenderer.invoke('fetch-user-profile');
      if (r && r.ok && r.data) {
        profileName = String(r.data.username || r.data.name || '').trim();
      }
    } catch (e) { /* 未激活或平台不可达时忽略 */ }
    return profileName;
  }

  /** 手动配置的显示名优先，其次平台 username */
  function effectiveName() {
    return (store.get('displayName', '') || '').trim() || profileName || '';
  }

  /** 头像统一用荐智 logo，取不到图才退回首字 */
  function paintAvatar(el) {
    if (!el) return;
    // 账号头像用名字首字，聊天区的品牌图由注入负责，两者不混用
    el.style.background = '';
    el.style.color = '';
    el.textContent = (effectiveName() || '你').slice(0, 1);
  }

  function paintName() {
    const n = effectiveName();
    const sd = $('#sdUserName');
    if (sd) sd.textContent = n || '你好';
    paintAvatar($('#sdAv'));
    paintAvatar($('#popAv'));
    text('popName', n || '你好');
    text('userName', n || '你好');
  }


  /** 控制台是否可以安全执行脚本：已挂载 + dom-ready 过 */
  function consoleReady(wv) {
    if (!wv || typeof wv.executeJavaScript !== 'function') return false;
    if (wv.__jzReady === true) return true;
    // __jzReady 会被 did-start-loading 置为 false，而某些 SPA 导航之后 dom-ready
    // 不再触发，标记就一直是 false。只要 URL 已经是真实地址，就按可用处理。
    // 兜底：__jzReady 只在 bindWebviewCss 里维护，一旦那段没跑到就会一直是 undefined，
    // 表现为「页面明明加载了却提示控制台未就绪」。URL 有值且不是空白页就认为可用。
    try {
      const url = wv.getURL && wv.getURL();
      if (url && url !== 'about:blank') return true;
    } catch (e) { /* ignore */ }
    return false;
  }

  function runGuest(wv, body) {
    // 未 dom-ready 时 Electron 会同步抛「WebView must be attached to the DOM」，
    // 必须在调用前拦住，否则会冒到全局错误里弹红条
    if (!consoleReady(wv)) return Promise.resolve('skip');

    const script = "(function(){try{" + body + "return 'ok';}catch(e){return 'err:'+(e&&e.message);}})()";
    let pending;
    try {
      pending = wv.executeJavaScript(script);
    } catch (e) {
      return Promise.resolve('sync-error');
    }
    if (!pending || typeof pending.then !== 'function') return Promise.resolve('no-promise');
    return pending.then((r) => r).catch(() => 'reject');
  }

  let lastChromeAt = 0;
  /**
   * 原生侧栏改造（幂等补丁 + 事件委托 + DOM 变更守护）
   *
   * 为什么这么写：
   *   控制台是 lit 渲染，路由切换或状态变化会把 .sidebar 重绘，我们插进去的节点
   *   和绑在节点上的监听会一起消失。之前只靠 3 秒轮询补写，中间窗口期用户能看到
   *   "样式丢失"，而且设置链接一旦脱管就退回原生跳转，再次触发整条侧栏重绘。
   *
   *   现在：
   *   1) 补丁写成幂等函数 window.__jzSidebar()，只补缺失的节点；
   *   2) 点击/悬停走 document 级委托，节点被替换也不会失效；
   *   3) guest 里装 MutationObserver + history 钩子，侧栏一变就立刻补，毫秒级；
   *   4) 外壳的低频定时器只作兜底。
   */
  function rewriteConsoleSidebar(wv) {
    if (!consoleReady(wv)) return;
    const rawName = ($('#userName') && $('#userName').textContent) || 'AI 员工';
    const userName = (rawName.trim() || 'AI 员工').replace(/[<>&"']/g, '');
    const moreIcon = '<svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">'
      + '<circle cx="5" cy="12" r="1.7"/><circle cx="12" cy="12" r="1.7"/><circle cx="19" cy="12" r="1.7"/></svg>';

    // 这三项是「外壳状态」在控制台里的镜像：控制台重绘会冲掉，所以每次都随补丁写回
    const navHidden = store.get('sideCollapsed', false) === true;
    const dark = document.body.classList.contains('dark');
    const p = currentPrefs || {};
    const prefsSnap = {
      trayMinimize: !!p.trayMinimize,
      autoLaunch: !!p.autoLaunch,
      preventSleep: !!p.preventSleep,
      proxyUrl: p.proxyUrl || ''
    };

    const patch = `
      var NAME = ${JSON.stringify(userName)};
      var MORE_ICON = ${JSON.stringify(moreIcon)};
      var NAV_HIDDEN = ${navHidden ? 'true' : 'false'};
      var DARK = ${dark ? 'true' : 'false'};
      var PREFS = ${JSON.stringify(prefsSnap)};

      // ---- 品牌 ----
      var titleEl = document.querySelector('.sidebar-brand__title');
      if (titleEl && titleEl.textContent !== '荐智 CoWorker') titleEl.textContent = '荐智 CoWorker';
      var brand = document.querySelector('.sidebar-brand__identity');
      if (brand && !brand.querySelector('.jz-brand-sub')) {
        var sub = document.createElement('div');
        sub.className = 'jz-brand-sub';
        sub.innerHTML = '<i></i><span>运行中 · v1.0.0</span>';
        brand.appendChild(sub);
      }

      // ---- 导航：更多功能（沿用原生 nav-item 结构） ----
      var nav = document.querySelector('.sidebar-nav');
      if (nav) {
        var entry = nav.querySelector('.jz-more-entry');
        if (entry && !entry.querySelector('.jz-beta')) {
          entry.parentNode.removeChild(entry);
          entry = null;
        }
        if (!entry) {
          var b = document.createElement('button');
          b.type = 'button';
          b.className = 'nav-item jz-more-entry';
          var ic = document.createElement('span');
          ic.className = 'nav-item__icon';
          ic.innerHTML = MORE_ICON;
          b.appendChild(ic);
          var sp = document.createElement('span');
          sp.className = 'nav-item__text';
          sp.textContent = '更多功能';
          b.appendChild(sp);
          var bt = document.createElement('span');
          bt.className = 'jz-beta';
          bt.textContent = 'BETA';
          b.appendChild(bt);
          var moreSection = nav.querySelector('.nav-section--more');
          if (moreSection) nav.insertBefore(b, moreSection);
          else nav.appendChild(b);
        }
      }

      // ---- 最近会话标题右侧的 + ----
      var head = document.querySelector('.sidebar-recent-sessions__head');
      if (head && !head.querySelector('.jz-add')) {
        var add = document.createElement('button');
        add.type = 'button';
        add.className = 'jz-add';
        add.title = '新建会话';
        add.innerHTML = "<svg width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='currentColor' stroke-width='2.2'><path d='M12 5v14M5 12h14'/></svg>";
        add.addEventListener('click', function (e) {
          e.preventDefault();
          e.stopPropagation();
          var ns = document.querySelector('.sidebar-new-session');
          if (ns) ns.click();
        });
        head.appendChild(add);
      }

      // ---- 底栏：头像 + 员工名，隐藏原生状态点与文档入口 ----
      var bar = document.querySelector('.sidebar-footer-bar');
      if (bar) {
        if (!bar.querySelector('.jz-me')) {
          var me = document.createElement('button');
          me.type = 'button';
          me.className = 'jz-me';
          var av = document.createElement('span');
          av.className = 'jz-av';
          av.textContent = '制';
          var nm = document.createElement('span');
          nm.className = 'jz-nm';
          nm.textContent = NAME;
          me.appendChild(av);
          me.appendChild(nm);
          bar.insertBefore(me, bar.firstChild);
        }
        var dot = bar.querySelector('.sidebar-status__dot');
        if (dot) dot.style.display = 'none';
        var docs = bar.querySelector('a[href*="docs.openclaw.ai"]');
        if (docs) docs.style.display = 'none';
      }

      // ---- 外壳状态镜像：折叠 / 深色 ----
      var shell = document.querySelector('.shell');
      if (shell) {
        shell.classList.toggle('jz-nav-hidden', NAV_HIDDEN);
        // 原生在 ≤1100px 用单列 grid + 抽屉，光靠 class 压不住列宽，
        // 折叠时直接写内联（最高优先级），展开时清掉、交回原生列模板。
        if (NAV_HIDDEN) {
          shell.style.setProperty('grid-template-columns', '0px minmax(0, 1fr)', 'important');
        } else {
          shell.style.removeProperty('grid-template-columns');
        }
        // 原生自己还有一套折叠态（.shell--nav-collapsed = 78px 窄轨），
        // 它用 grid-template-columns 直接写死列宽，只改 --shell-nav-width 顶不回来，
        // 所以展开时必须把这个类一起去掉。
        if (!NAV_HIDDEN && shell.classList.contains('shell--nav-collapsed')) {
          shell.classList.remove('shell--nav-collapsed');
        }
      }
      // 主题以原生属性为准：控制台的对话区、侧栏都跟着它变色
      var wantMode = DARK ? 'dark' : 'light';
      if (document.documentElement.getAttribute('data-theme-mode') !== wantMode) {
        document.documentElement.setAttribute('data-theme-mode', wantMode);
      }

      // ---- 原生设置页里的「客户端」卡片（页面重绘会冲掉，随补丁写回） ----
      var grid = document.querySelector('.qs-grid');
      if (grid) {
        var swState = function (btn, on) {
          if (btn && btn.classList.contains('on') !== !!on) btn.classList.toggle('on', !!on);
        };
        var card = grid.querySelector('.jz-client-card');

        if (!card) {
          var mkRow = function (label, key) {
            var row = document.createElement('div');
            row.className = 'qs-row';
            var lab = document.createElement('span');
            lab.className = 'qs-row__label';
            lab.textContent = label;
            row.appendChild(lab);
            var sw = document.createElement('button');
            sw.type = 'button';
            sw.className = 'jz-sw' + (PREFS[key] ? ' on' : '');
            sw.setAttribute('data-pref', key);
            sw.addEventListener('click', function (e) {
              e.preventDefault();
              var on = !sw.classList.contains('on');
              sw.classList.toggle('on', on);
              window.__jzAct('pref/' + key + '/' + (on ? '1' : '0'));
            });
            row.appendChild(sw);
            return row;
          };

          card = document.createElement('div');
          card.className = 'qs-card jz-client-card';

          var head = document.createElement('div');
          head.className = 'qs-card__header';
          var hl = document.createElement('div');
          hl.className = 'qs-card__header-left';
          var ti = document.createElement('h3');
          ti.className = 'qs-card__title';
          ti.textContent = '客户端';
          hl.appendChild(ti);
          head.appendChild(hl);
          card.appendChild(head);

          var body = document.createElement('div');
          body.className = 'qs-card__body';
          body.appendChild(mkRow('关闭窗口时最小化到托盘', 'trayMinimize'));
          body.appendChild(mkRow('开机自动启动', 'autoLaunch'));
          body.appendChild(mkRow('运行时防止系统休眠', 'preventSleep'));

          var pr = document.createElement('div');
          pr.className = 'qs-row jz-proxy-row';
          var pl = document.createElement('span');
          pl.className = 'qs-row__label';
          pl.textContent = '网络代理';
          pr.appendChild(pl);
          var pw = document.createElement('div');
          pw.className = 'jz-proxy';
          var inp = document.createElement('input');
          inp.className = 'jz-inp';
          inp.placeholder = 'http://127.0.0.1:7890';
          inp.value = PREFS.proxyUrl || '';
          var sv = document.createElement('button');
          sv.type = 'button';
          sv.className = 'jz-save';
          sv.textContent = '保存';
          sv.addEventListener('click', function () {
            window.__jzAct('proxy/' + encodeURIComponent((inp.value || '').trim()));
          });
          pw.appendChild(inp);
          pw.appendChild(sv);
          pr.appendChild(pw);
          body.appendChild(pr);

          card.appendChild(body);
          grid.appendChild(card);
        } else {
          // 卡片已存在：只同步开关状态，不重建（重建会打断指针）
          swState(card.querySelector('[data-pref="trayMinimize"]'), PREFS.trayMinimize);
          swState(card.querySelector('[data-pref="autoLaunch"]'), PREFS.autoLaunch);
          swState(card.querySelector('[data-pref="preventSleep"]'), PREFS.preventSleep);
          var proxyInput = card.querySelector('.jz-inp');
          if (proxyInput && document.activeElement !== proxyInput && proxyInput.value !== (PREFS.proxyUrl || '')) {
            proxyInput.value = PREFS.proxyUrl || '';
          }
        }
      }

      // ---- 缺失判定：守护逻辑只在这几项真缺时才跑补丁 ----
      window.__jzNeed = function () {
        if (!document.querySelector('.jz-me')) return true;
        if (!document.querySelector('.jz-more-entry .jz-beta')) return true;
        if (!document.querySelector('.jz-add')) return true;
        var tt = document.querySelector('.sidebar-brand__title');
        if (tt && tt.textContent !== '荐智 CoWorker') return true;

        // 外壳状态镜像被冲掉时也要补
        var sh = document.querySelector('.shell');
        if (sh && sh.classList.contains('jz-nav-hidden') !== NAV_HIDDEN) return true;
        var curMode = document.documentElement.getAttribute('data-theme-mode');
        if (curMode && curMode !== (DARK ? 'dark' : 'light')) return true;
        if (document.querySelector('.qs-grid') && !document.querySelector('.jz-client-card')) return true;

        return false;
      };

      // ---- 事件委托：节点被重绘替换也不会丢 ----
      if (!window.__jzDelegated) {
        window.__jzDelegated = 1;

        document.addEventListener('click', function (e) {
          var t = e.target;
          if (!t || !t.closest) return;

          var inFooter = t.closest('.sidebar-footer-bar');
          if (inFooter) {
            var link = t.closest('a');
            if (link && String(link.getAttribute('href') || '').indexOf('/settings') === 0) {
              e.preventDefault();
              e.stopPropagation();
              window.__jzAct('settings');
              return;
            }
            if (t.closest('.sidebar-pair-mobile')) {
              e.preventDefault();
              e.stopPropagation();
              window.__jzAct('mobile');
              return;
            }
          }
          if (t.closest('.jz-me')) {
            e.preventDefault();
            e.stopPropagation();
            window.__jzAct('user');
            return;
          }
          if (t.closest('.jz-more-entry')) {
            e.preventDefault();
            e.stopPropagation();
            window.__jzAct('more');
          }
        }, true);

        // 原生主题：控制台自己改 html[data-theme-mode]，外壳跟着变
        if (!window.__jzThemeWatch) {
          window.__jzThemeWatch = 1;
          var lastMode = '';
          var pushMode = function () {
            var m = document.documentElement.getAttribute('data-theme-mode') || '';
            if (!m || m === lastMode) return;
            lastMode = m;
            try { window.__jzAct('native-' + (m === 'dark' ? 'dark' : 'light')); } catch (e) {}
          };
          try {
            new MutationObserver(pushMode).observe(document.documentElement, {
              attributes: true,
              attributeFilter: ['data-theme-mode']
            });
          } catch (e) {}
        }

        // 页面内任意按下：通知外壳收起浮层
        // （webview 已有焦点时不会再触发 focus，只靠 focus 事件浮层会一直挂着）
        document.addEventListener('mousedown', function () {
          try { window.__jzAct('guest-click'); } catch (e) {}
        }, true);

        // 手机图标的悬停出码：mouseover/mouseout 委托，避免 mouseenter 绑在会被替换的节点上
        var hoverTimer = null;
        document.addEventListener('mouseover', function (e) {
          if (!e.target || !e.target.closest) return;
          if (!e.target.closest('.sidebar-pair-mobile')) return;
          clearTimeout(hoverTimer);
          hoverTimer = setTimeout(function () {
            window.__jzAct('mobile-hover');
          }, 320);
        }, true);
        document.addEventListener('mouseout', function (e) {
          if (!e.target || !e.target.closest) return;
          var btn = e.target.closest('.sidebar-pair-mobile');
          if (!btn) return;
          clearTimeout(hoverTimer);
          // 真正离开按钮（不是移到按钮内的子元素）才通知外壳收浮窗
          var to = e.relatedTarget;
          if (to && btn.contains(to)) return;
          window.__jzAct('mobile-leave');
        }, true);
      }
    `;

    const guard = `
      if (!window.__jzSidebarGuard) {
        window.__jzSidebarGuard = 1;

        var kick = function () {
          if (window.__jzBusy) return;
          if (window.__jzNeed && !window.__jzNeed()) return;
          clearTimeout(window.__jzKick);
          window.__jzKick = setTimeout(function () {
            try {
              if (window.__jzSidebar) window.__jzSidebar();
            } catch (e) {}
          }, 40);
        };

        try {
          new MutationObserver(kick).observe(document.body, { childList: true, subtree: true });
        } catch (e) {}

        var wrap = function (name) {
          var orig = history[name];
          if (!orig || orig.__jzWrapped) return;
          var fn = function () {
            var r = orig.apply(this, arguments);
            kick();
            return r;
          };
          fn.__jzWrapped = 1;
          history[name] = fn;
        };
        wrap('pushState');
        wrap('replaceState');

        window.addEventListener('popstate', kick);
        window.addEventListener('hashchange', kick);
        // 兜一层定时：极端情况下（观察器被卸载、节点被整体替换）也能自愈
        setInterval(kick, 4000);
      }
    `;

    const script = `
      window.__jzAct = window.__jzAct || function (a) {
        try {
          var old = document.title;
          document.title = 'jzai|' + a + '|' + Date.now();
          setTimeout(function () {
            try { document.title = old; } catch (e) {}
          }, 400);
        } catch (e) {}
      };

      window.__jzSidebar = function () {
        window.__jzBusy = 1;
        try {
          ${patch}
        } catch (e) {
        } finally {
          window.__jzBusy = 0;
        }
      };

      ${guard}

      window.__jzSidebar();
    `;

    runGuest(wv, script);
  }

  function bindWebviewCss() {
    // 出问题时可临时关闭：localStorage.setItem('cw.hideOpenClawNav', 'false')
    if (store.get('hideOpenClawNav', true) === false) return;
    const wv = $('#gatewayWebview');
    if (!wv) return;
    // 页面开始重载时先收回就绪标记，避免 reload 期间调进
    wv.addEventListener('did-start-loading', () => {
      try { wv.__jzReady = false; } catch (e) { /* ignore */ }
      syncTopbarButtons();
    });

    wv.addEventListener('dom-ready', () => {
      // 标记就绪：注入类操作只有到这一步才被允许
      try { wv.__jzReady = true; } catch (e) { /* ignore */ }
      syncTopbarButtons();
      injectNavCss(wv);
      // 控制台加载完才能读到当前会话，这里补一次选中态
      markSideActive(resolveActiveSessionKey());
      // 立即写一次：深色/折叠状态要在首帧前落下，否则会闪一下浅色
      rewriteConsoleSidebar(wv);
      [800, 2000, 4000, 8000, 15000].forEach((t) => {
        setTimeout(() => rewriteConsoleSidebar(wv), t);
      });
      // 侧栏自愈已交给 guest 内的 MutationObserver（毫秒级），
      // 这里只做低频兜底，避免每 3 秒往页面里塞一次脚本
      let chromeTicks = 0;
      const chromeTimer = setInterval(() => {
        rewriteConsoleSidebar(wv);
        chromeTicks += 1;
        if (chromeTicks > 150) clearInterval(chromeTimer);
      }, 12000);

    });

    // 控制台内部切会话 / 新建会话后，侧栏和选中态要跟着变
    const scheduleSideSync = () => {
      if (scheduleSideSync.timer) clearTimeout(scheduleSideSync.timer);
      scheduleSideSync.timer = setTimeout(() => {
        try {
          const h = wv.getURL ? wv.getURL() : '';
          const m = /[?&]session=([^&#]+)/.exec(h || '');
          if (m) {
            const k = cleanSessionKey(m[1]);
            // 草稿面板里控制台会把默认会话写回地址栏，主会话这种不认
            const isDefaultEcho = draftMode && /^agent:[^:]+:main$/.test(k);
            if (!isDefaultEcho) {
              activeSessionKey = k;
              draftMode = false;
            }
          }
        } catch (e) { /* ignore */ }
        loadSideSessions().catch(() => {});
        markSideActive(activeSessionKey);
        syncNewSessionCurrent();
      }, 800);
    };
    wv.addEventListener('did-navigate', scheduleSideSync);
    wv.addEventListener('did-navigate-in-page', scheduleSideSync);
    // webview 可能在本脚本执行前就已加载完成
    try {
      if (wv.getURL && wv.getURL() && wv.getURL() !== 'about:blank') {
        // getURL 有值说明页面已加载（bindWebviewCss 晚于 dom-ready 的情况）。
        // about:blank 要排除：它会让 __jzReady 提前变 true，之后的注入全打在空白页上。
        try { wv.__jzReady = true; } catch (e) { /* ignore */ }
        injectNavCss(wv);
        rewriteConsoleSidebar(wv);
        setTimeout(() => rewriteConsoleSidebar(wv), 1000);
      }
    } catch (e) {
      /* 未就绪时忽略，等 dom-ready */
    }
  }

  /* ==================== 控制台页面导航 ====================
     OpenClaw 自己的侧栏和顶栏被外壳收掉了，这里给它留一个入口：
     点击后在 webview 内点对应的导航链接（SPA 路由），失败提示手动进入。
  ========================================================= */
  const CONSOLE_PAGES = [
    { path: 'sessions', label: '会话' },
    { path: 'tasks', label: '任务' },
    { path: 'skills', label: '技能' },
    { path: 'cron', label: '定时任务' },
    { path: 'usage', label: '用量' },
    { path: 'logs', label: '日志' },
    { path: 'settings', label: '设置' }
  ];

  function openConsolePage(path) {
    enterRuntime('控制台 · ' + path);
    const wv = $('#gatewayWebview');
    if (!consoleReady(wv)) {
      toast('控制台未就绪');
      return;
    }
    const script = `(() => {
      const key = '${path}';
      const links = [...document.querySelectorAll('a[href], button, [role="button"]')];
      const hit = links.find((el) => {
        const href = (el.getAttribute('href') || '').toLowerCase();
        const label = (el.textContent || '').trim();
        return href.includes(key) || label === key;
      });
      if (hit) { hit.click(); return 'ok'; }
      if (location.hash !== '#' + '/' + key) { location.hash = '#/' + key; return 'hash'; }
      return 'none';
    })()`;
    try {
      wv.executeJavaScript(script).then((r) => {
        if (r === 'none') toast('控制台里没有找到该入口');
      }).catch(() => toast('控制台未加载完成'));
    } catch (e) {
      toast('控制台未就绪');
    }
  }

  /** 打开控制台设置里的某个 tab（合并入口，不再单独维护一套运行时设置） */
  function openWebviewModal() {
    $('#webviewBackdrop')?.classList.add('show');
    $('#webviewContainer')?.classList.add('modal');
  }

  function closeWebviewModal() {
    $('#webviewBackdrop')?.classList.remove('show');
    $('#webviewContainer')?.classList.remove('modal');
  }

  function openConsoleSettings(tab) {
    enterRuntime('控制台 · 设置');
    openWebviewModal();
    const wv = $('#gatewayWebview');
    if (!consoleReady(wv)) {
      toast('控制台未就绪');
      return;
    }
    const t = String(tab || '').replace(/[^a-z-]/g, '');
    const script = `(() => {
      const path = '/settings${t ? '/' + t : ''}';
      try {
        history.pushState({}, '', path);
        window.dispatchEvent(new PopStateEvent('popstate'));
        return 'ok';
      } catch (e) { return 'fail'; }
    })()`;
    wv.executeJavaScript(script).catch(() => toast('控制台未就绪'));
  }

  /* ==================== 更新检查 ====================
     客户端版本由平台托管：管理员在平台上传新安装包后，这里能查到并直接下载。
     早先调的是网关 update.status，它返回的是 OTA 重启哨兵，不是版本号。
  ==================================================== */
  async function checkUpdate(manual) {
    const pop = $('#updatePop');
    try {
      const r = await ipcRenderer.invoke('check-app-update');
      if (!r || !r.ok) {
        if (manual) toast('检查更新失败：' + ((r && r.error) || '无法连接平台'));
        pop?.classList.remove('show');
        return;
      }
      if (!r.available) {
        if (manual) toast(`已是最新版本（v${r.current}）`);
        pop?.classList.remove('show');
        return;
      }
      // 点过「忽略此版本」的，不再自动弹；手动点检查更新仍然会提示
      const skipped = store.get('updateSkippedVersion', '');
      if (!manual && skipped && skipped === r.latest) return;
      const dismissedAt = Number(store.get('updateDismissed', 0)) || 0;
      if (!manual && Date.now() - dismissedAt < 12 * 3600 * 1000) return;

      const mb = r.size ? `（${(r.size / 1024 / 1024).toFixed(1)} MB）` : '';
      const txt = $('#udText');
      if (txt) txt.textContent = `客户端 v${r.current} → v${r.latest}${mb}，下载完成后会自动启动安装向导。`;
      if (pop) {
        pop.dataset.latestVersion = r.latest || '';
        pop.classList.add('show');
      }
    } catch (e) {
      if (manual) toast('检查更新失败：' + (e.message || '未知错误'));
    }
  }

  /** 分段选择器：给一组 .sg 绑定选中态与回调 */
  /** 把弹层贴到触发按钮下方，避免在窗口底部弹出一大块 */
  function placePopover(pop, anchor) {
    if (!pop || !anchor) return;
    const rect = anchor.getBoundingClientRect();
    pop.style.bottom = 'auto';
    pop.style.top = Math.round(rect.bottom + 6) + 'px';
    pop.style.left = Math.round(rect.left) + 'px';
    const width = pop.offsetWidth || 240;
    if (rect.left + width > window.innerWidth - 12) {
      pop.style.left = Math.max(12, window.innerWidth - width - 12) + 'px';
    }
    const height = pop.offsetHeight || 220;
    if (rect.bottom + 6 + height > window.innerHeight - 12) {
      pop.style.top = Math.max(12, window.innerHeight - height - 12) + 'px';
    }
  }

  /** 复用控制台自带的搜索（Ctrl/⌘+K 命令面板），不再自建输入框 */
  function openConsoleSearch() {
    const wv = $('#gatewayWebview');
    if (!consoleReady(wv)) {
      toast('控制台未就绪');
      return;
    }
    const script = `(() => {
      try {
        const opts = { key: 'k', code: 'KeyK', keyCode: 75, which: 75, ctrlKey: true, metaKey: true, bubbles: true, cancelable: true };
        window.dispatchEvent(new KeyboardEvent('keydown', opts));
        document.dispatchEvent(new KeyboardEvent('keydown', opts));
      } catch (e) { /* ignore */ }
      const btn = Array.from(document.querySelectorAll('button,[role="button"]')).find((el) => {
        const t = (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '');
        return /搜索|search/i.test(t);
      });
      if (btn) { btn.click(); return 'click'; }
      return 'key';
    })()`;
    wv.executeJavaScript(script).catch(() => toast('控制台未就绪'));
  }

  /** 复用控制台自带的筛选面板（筛选状态 / 筛选时间） */
  function openConsoleFilter() {
    const wv = $('#gatewayWebview');
    if (!consoleReady(wv)) {
      toast('控制台未就绪');
      return;
    }
    const clickFilter = `(() => {
      const btn = Array.from(document.querySelectorAll('button,[role="button"]')).find((el) => {
        const text = (el.getAttribute('aria-label') || '') + ' ' + (el.getAttribute('title') || '') + ' ' + (el.textContent || '');
        return /筛选|filter/i.test(text) && !/筛选设置项/.test(text);
      });
      if (btn) { btn.click(); return 'ok'; }
      return 'none';
    })()`;
    wv.executeJavaScript(clickFilter).then((r) => {
      if (r === 'ok') return;
      // 当前页没有筛选面板，退到会话页再试一次
      wv.executeJavaScript(`(() => {
        history.pushState({}, '', '/sessions');
        window.dispatchEvent(new PopStateEvent('popstate'));
        return 'nav';
      })()`).then(() => {
        setTimeout(() => {
          wv.executeJavaScript(clickFilter).then((r2) => {
            if (r2 !== 'ok') toast('当前页面没有筛选面板，可在会话页使用');
          }).catch(() => {});
        }, 900);
      }).catch(() => toast('控制台未就绪'));
    }).catch(() => toast('控制台未就绪'));
  }

  /* ==================== 客户端偏好 ====================
     开关与代理的界面在自建设置中心（sc-general），这里只负责首屏把值读进来。
     旧版本那段 setSwitch/initSeg 绑的都是已删除的元素，属于纯空转，已移除。
  ==================================================== */
  async function loadPrefs() {
    try {
      currentPrefs = (await ipcRenderer.invoke('app-prefs-get')) || {};
    } catch (e) {
      currentPrefs = {};
    }
  }

  /* ==================== 概览数据 ==================== */
  let cachedState = null;

  function currentMainUrl() {
    try {
      // renderer.js 顶层声明了 let mainUrl，同页面脚本共享全局词法环境
      return typeof mainUrl === 'string' ? mainUrl : '';
    } catch (e) {
      return '';
    }
  }

  function pill(el, ok, text) {
    if (!el) return;
    el.classList.toggle('ok', !!ok);
    el.classList.toggle('warn', ok === false);
    el.innerHTML = `<span class="d"></span>${text}`;
  }

  function text(id, value) {
    const el = document.getElementById(id);
    if (el) el.textContent = value;
  }

  async function refreshState() {
    // 先拿平台用户名，下面拼「你好，xxx」要用
    if (!profileName) {
      await loadProfileName();
    }
    let state = null;
    try {
      state = await ipcRenderer.invoke('get-init-state');
    } catch (e) {
      console.warn('[UI] 读取初始化状态失败', e);
    }
    cachedState = state || null;

    const activated = !!(state && state.needEnroll === false);
    // 平台没下发用户名，用本地配置的显示名称；没配就显示「你好」
    const coworker = effectiveName() || '你好';
    const enterprise = (state && state.onboarding && (state.onboarding.enterpriseName || state.onboarding.companyName)) || '';

    text('ovCoworker', coworker || (activated ? '已授权员工' : '未激活'));
    text('ovAuth', activated ? (state.serverReachable === false ? '已激活 · 服务不可达' : '已激活') : '未激活');
    pill($('#ovAuthPill'), activated, activated ? '已授权' : '未授权');
    text('setCoworkerName', coworker || '未激活');
    text('accCoworker', coworker || (activated ? '已授权员工' : '未激活'));
    pill($('#accAuthPill'), activated, activated ? '已授权' : '未授权');
    text('aboutEnt', enterprise || (activated ? '已授权企业' : '未授权'));
    pill($('#aboutAuthPill'), activated, activated ? '已授权' : '未授权');
    text('accEnt', enterprise || (activated ? '已授权企业' : '未授权'));
    pill($('#accAuthPill2'), activated, activated ? '已授权' : '未授权');
    text('popName', coworker);
    text('popEnt', enterprise || (activated ? '已授权' : '未激活'));
    text('userName', coworker);
    // 自绘侧栏的头像与名称跟随绑定的 AI 员工
    const sdUserName = $('#sdUserName');
    if (sdUserName) sdUserName.textContent = coworker;
    paintAvatar($('#sdAv'));
    paintAvatar($('#popAv'));
    const heroTitle = $('#heroTitle');
    if (heroTitle) heroTitle.textContent = coworker || '荐智 CoWorker';
    const heroSub = $('#heroSub');
    if (heroSub) heroSub.textContent = enterprise ? `${enterprise} · 企业 AI 员工` : '企业 AI 员工客户端';

    // 通道状态以网关的 channels.status 为准（本地引导记录不代表真的绑上了）
    renderChannels();
    syncRuntimeInfo();
  }

  /* ---------------- 通道状态 ----------------
     唯一来源是网关 channels.status 的 configured 字段。
     以前用「客户端是否已激活」推断微信已绑，会出现没绑也显示已绑定。
  ------------------------------------------ */
  let channelState = { wechat: null, ding: null };
  // 刚扫码成功的保护窗口：插件把状态写回网关有延迟，这期间不要把「已绑定」翻回未绑定
  let wechatBoundAt = 0;

  function setChannelButton(btn, bound) {
    if (!btn) return;
    btn.textContent = bound ? '管理' : '绑定';
    // 未绑定用主按钮引导，已绑定降为次级按钮，风格和设置里其它按钮一致
    btn.classList.toggle('solid', !bound);
  }

  function renderChannels() {
    const w = channelState.wechat;
    const d = channelState.ding;

    pill($('#chWechatPill'), w === null ? undefined : w, w === null ? '—' : (w ? '已绑定' : '未绑定'));
    pill($('#chDingPill'), d === null ? undefined : d, d === null ? '—' : (d ? '已绑定' : '未绑定'));
    setChannelButton($('#chWechatBtn'), w === true);
    setChannelButton($('#chDingBtn'), d === true);

    text('ovWechat', w === null ? '—' : (w ? '已绑定' : '未绑定'));
    text('ovDingtalk', d === null ? '—' : (d ? '已绑定' : '未绑定'));
    const ovW = $('#ovBindWechat');
    if (ovW) ovW.textContent = w ? '管理' : '绑定';
    const ovD = $('#ovBindDingtalk');
    if (ovD) ovD.textContent = d ? '管理' : '绑定';

    const count = (w ? 1 : 0) + (d ? 1 : 0);
    const badge = $('#chCount');
    if (badge) badge.textContent = String(count);

    renderMobileWechat();
    renderWxQr();
    // 通道状态晚于用户切 tab 到达时补一次自动取码
    if (channelState.wechat === false && wxQr.phase === 'idle'
      && $('#mobilePop')?.classList.contains('show')
      && $('#mobilePop .mt.on')?.dataset.mt === 'wechat') {
      startWxQr();
    }
  }

  function renderMobileWechat() {
    const bound = channelState.wechat === true;
    const stat = $('#mWxStat');
    if (stat) {
      stat.textContent = channelState.wechat === null
        ? '微信助理 · 状态未知'
        : (bound ? '微信助理 · 已绑定' : '微信助理 · 未绑定');
    }
    const btn = $('#mWxBind');
    if (btn) {
      btn.textContent = bound ? '重新绑定' : '绑定';
      btn.classList.toggle('solid', !bound);
    }
  }

  /* ==================== 微信扫码（浮窗内） ====================
     「关联微信」tab 以前只放一枚按钮，点了会收起浮窗、再弹通道遮罩；现在二维码
     直接画在 tab 里，与「移动端 App」共用同一块固定高度区域，切 tab 不改外框。

     二维码由主进程用本地 qrcode 库渲染成 data URL（私有化环境没有外网，在线
     二维码服务不可用），随 wechat-login-qrcode 事件一次带回。
  ========================================================== */
  const WX_OK_ICON = '<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5 5L20 6.5"/></svg>';
  const wxQr = { phase: 'idle', url: '', dataUrl: '', error: '' };
  let wxQrPending = false;
  let wxQrRendered = '';

  function renderWxQr() {
    const box = $('#mWxQr');
    if (!box) return;
    // 通道状态刷新会反复调这里，内容没变就不重绘，避免二维码图片闪一下
    const key = [wxQr.phase, wxQr.dataUrl || wxQr.url, wxQr.error, channelState.wechat].join('|');
    if (key === wxQrRendered && box.childElementCount) return;
    wxQrRendered = key;

    if (wxQr.phase === 'loading') {
      box.innerHTML = '<div class="mp-qr-holder">正在向微信申请二维码…</div>';
      return;
    }
    if (wxQr.phase === 'qr') {
      const src = wxQr.dataUrl
        || (wxQr.url ? `https://api.qrserver.com/v1/create-qr-code/?size=300x300&data=${encodeURIComponent(wxQr.url)}` : '');
      box.innerHTML = src
        ? `<img src="${src}" alt="微信绑定二维码" />`
        : '<div class="mp-qr-holder">未取到二维码<br><button class="sbtn" id="mWxRetry">重试</button></div>';
      bindWxRetry();
      return;
    }
    if (wxQr.phase === 'error') {
      box.innerHTML = `<div class="mp-qr-holder">${escapeHtml(wxQr.error || '二维码获取失败')}<br><button class="sbtn" id="mWxRetry">重试</button></div>`;
      bindWxRetry();
      return;
    }
    if (channelState.wechat === true) {
      box.innerHTML = `<div class="mp-qr-note">
        <div class="mp-qr-badge">${WX_OK_ICON}</div>
        <b>微信已绑定</b>
        在微信里直接给 AI 员工下指令<br>换号请点下方「重新绑定」
      </div>`;
      return;
    }
    // 通道状态还没读到时不要自动拉码，否则会先弹一句「Gateway 未运行」
    box.innerHTML = channelState.wechat === null
      ? '<div class="mp-qr-holder">网关就绪后自动获取二维码</div>'
      : '<div class="mp-qr-holder">点下方「绑定」获取二维码</div>';
  }

  function bindWxRetry() {
    const retry = $('#mWxRetry');
    if (retry) {
      retry.addEventListener('click', (e) => {
        e.stopPropagation();
        startWxQr();
      });
    }
  }

  async function startWxQr() {
    if (wxQrPending) return;
    wxQrPending = true;
    wxQr.phase = 'loading';
    wxQr.error = '';
    renderWxQr();
    syncMobileHint();
    try {
      const result = await ipcRenderer.invoke('wechat-login');
      if (!result || !result.success) {
        wxQr.phase = 'error';
        wxQr.error = (result && result.error) || '启动微信登录失败';
      }
    } catch (err) {
      wxQr.phase = 'error';
      wxQr.error = err.message || '启动微信登录异常';
    } finally {
      wxQrPending = false;
      renderWxQr();
      syncMobileHint();
    }
  }

  function syncMobileHint() {
    const hint = $('#mHint');
    if (!hint) return;
    const tab = $('#mobilePop .mt.on');
    if (!tab || tab.dataset.mt !== 'wechat') return;
    if (channelState.wechat === true) hint.textContent = '已绑定，可在微信里直接对话';
    else if (wxQr.phase === 'qr') hint.textContent = '微信扫一扫，向 AI 员工下指令';
    else hint.textContent = '扫码后即可在微信里对话';
  }

  try {
    ipcRenderer.on('wechat-login-qrcode', (_e, payload) => {
      if (!payload) return;
      wxQr.phase = 'qr';
      wxQr.url = payload.qrUrl || '';
      wxQr.dataUrl = payload.qrDataUrl || '';
      renderWxQr();
      syncMobileHint();
    });
    ipcRenderer.on('wechat-login-success', () => {
      wxQr.phase = 'idle';
      wxQr.url = '';
      wxQr.dataUrl = '';
      channelState.wechat = true;
      wechatBoundAt = Date.now();
      renderMobileWechat();
      renderWxQr();
      syncMobileHint();
      toast('微信已绑定');
      // 插件落盘到网关需要一点时间，立刻查会读到旧的 configured=false
      setTimeout(() => loadChannelStatus(), 1200);
    });
    ipcRenderer.on('wechat-login-error', (_e, payload) => {
      wxQr.phase = 'error';
      wxQr.error = (payload && payload.error) || '登录未完成或超时';
      renderWxQr();
      syncMobileHint();
    });
    ipcRenderer.on('wechat-login-timeout', () => {
      wxQr.phase = 'error';
      wxQr.error = '二维码已过期，请重新获取';
      renderWxQr();
      syncMobileHint();
    });
  } catch (e) {
    /* 非 Electron 环境（纯浏览器预览）忽略 */
  }

  async function loadChannelStatus() {
    try {
      const r = await gwRequestRetry('channels.status', {}, 2);
      const channels = (r && r.channels) || {};
      const gatewayWechat = !!(channels['openclaw-weixin'] && channels['openclaw-weixin'].configured);
      channelState = {
        // 扫码成功后 15 秒内保持已绑定，等插件把状态写回网关
        wechat: gatewayWechat || (wechatBoundAt > 0 && Date.now() - wechatBoundAt < 15000),
        ding: !!(channels['dingtalk-connector'] && channels['dingtalk-connector'].configured)
      };
      renderChannels();
    } catch (e) {
      /* 网关未就绪时保持占位 */
    }
  }

  function syncRuntimeInfo() {
    const status = $('#statusText') ? $('#statusText').textContent : '未知';
    text('ovRuntime', status);
    // 侧栏品牌下的运行状态
    const sdStatus = $('#sdStatus');
    if (sdStatus) sdStatus.textContent = `${status} · v1.0.0`;
    text('gwRuntime', 'OpenClaw 内置运行时');
    text('aboutRuntime', 'OpenClaw 内置运行时');
    const ok = status === '运行中' || status === '已连接';
    if (ok) markRuntimeReady();
    pill($('#ovRuntimePill'), ok, status);
    pill($('#gwWsPill'), ok, ok ? '监听中' : '未连接');
    text('gwMainUrl', currentMainUrl() || '未配置');
    text('accMainUrl', currentMainUrl() || '未配置');
    text('aboutUrl', currentMainUrl() || '未配置');
  }

  /* ==================== 初始化 ==================== */
  function init() {
    // 区分应用启动和 Ctrl+R 重载：sessionStorage 重载保留、重启清空。
    // 重启后默认进新会话，重载才回到上次看的会话。
    try {
      freshBoot = sessionStorage.getItem('cw.uinited') !== '1';
      sessionStorage.setItem('cw.uinited', '1');
    } catch (e) { /* ignore */ }
    // 启动就停在草稿面板：不要跟随控制台写回地址栏的默认会话
    if (freshBoot) draftMode = true;
    // 主题与字号
    applyTheme(themeMode);
    applyFont(store.get('font', 3));
    // 用户菜单里的版本号：客户端版本，跟网关是否起来无关
    ipcRenderer.invoke('app-version').then((av) => {
      if (av && av.ok && av.version) text('popVersion', 'v' + av.version);
    }).catch(() => {});
    // 旧版草稿会话的残留指针，会在点「新会话」时把页面带到一个旧会话
    if (store.get('draftSessionKey', '')) store.set('draftSessionKey', '');
    // 启动阶段先锁住侧栏，等控制台显示出来再按偏好展开
    setSideLocked(true);
    watchBootDone();

    // webview 监听尽早绑定：后面任何一处报错都不该影响控制台就绪判定
    bindWebviewCss();

    // 侧栏折叠
    const btnCollapse = $('#btnCollapse');
    if (btnCollapse) {
      btnCollapse.addEventListener('click', () => {
        setSideHidden(store.get('sideCollapsed', false) !== true);
      });
    }

    // 侧栏（自绘）：新建 / 用户 / 移动端 / 设置
    const sdNew = $('#sdNew');
    if (sdNew) sdNew.addEventListener('click', newSideSession);
    const sdNewTop = $('#sdNewTop');
    if (sdNewTop) sdNewTop.addEventListener('click', newSideSession);

    // 会话列表空白处右键：新建分组。会话行自己的右键菜单在 sideRow 里处理
    const sdRecentBox = $('#sdRecent');
    if (sdRecentBox) {
      sdRecentBox.addEventListener('contextmenu', (e) => {
        if (e.target.closest('.sidebar-recent-session')) return;
        e.preventDefault();
        e.stopPropagation();
        showListMenu(e.clientX, e.clientY);
      });
    }

    const sdUser = $('#sdUser');
    if (sdUser) {
      sdUser.addEventListener('click', (e) => {
        e.stopPropagation();
        $('#morePop')?.classList.remove('show');
        showMobile(false);
        showUserPop(!$('#userPop')?.classList.contains('show'));
      });
    }

    const sdSettings = $('#sdSettings');
    if (sdSettings) sdSettings.addEventListener('click', () => openSettings('general'));

    const sdMore = $('#sdMore');
    if (sdMore) {
      sdMore.addEventListener('click', (e) => {
        e.stopPropagation();
        openSideMenuPanel();
      });
    }
    applySideMenu();

    const sdAll = $('#sdAll');
    if (sdAll) sdAll.addEventListener('click', () => openConsolePage('sessions'));

    const sdSort = $('#sdSort');
    if (sdSort) {
      sdSort.addEventListener('click', (e) => {
        e.stopPropagation();
        const r = sdSort.getBoundingClientRect();
        showSortMenu(r.left, r.bottom + 4);
      });
    }


    const sdMobile = $('#sdMobile');
    if (sdMobile) {
      sdMobile.addEventListener('mouseenter', () => {
        ensurePairQr();
        selectMobileTab('app');
        cancelMobileExit();
        showMobile(true);
      });
      sdMobile.addEventListener('mouseleave', () => hideMobileSoon(320));
      sdMobile.addEventListener('click', () => {
        ensurePairQr();
        selectMobileTab('app');
        cancelMobileExit();
        showMobile(true);
      });
    }

    // 会话列表：先渲染缓存，再拉一次最新的
    applyMenuLayout();
    renderCachedSessions();
    loadSideSessions();
    // 侧栏状态轮询：捕获会话开始/结束执行，让转圈能自动出现和消失
    setInterval(() => {
      if (document.hidden) return;
      loadSideSessions().catch(() => {});
    }, 15000);

    // 初始面包屑（默认落在控制台会话区）
    const crumbInit = $('#crumb');
    if (crumbInit) crumbInit.textContent = '对话';

    // 导航
    $$('[data-view]').forEach((b) => {
      b.addEventListener('click', () => showView(b.dataset.view));
    });


    // 顶栏日志
    const btnTopLog = $('#btnTopLog');
    if (btnTopLog) btnTopLog.addEventListener('click', () => proxyClick('logToggle', '工作台'));



    const sfUser = $('#sfUser');
    if (sfUser) {
      sfUser.addEventListener('click', (e) => {
        e.stopPropagation();
        $('#morePop')?.classList.remove('show');
        mobilePinned = false;
        showMobile(false);
        showUserPop(!$('#userPop')?.classList.contains('show'));
      });
    }

    // 控制台在 CSS 宽度 ≤1100px 会切成移动端布局（侧栏变抽屉），
    // 1080 窗口正好落进去。缩放 0.9 把有效宽度拉到 1200 以上，保持桌面栅格。
    const gwv = $('#gatewayWebview');
    if (gwv && typeof gwv.setZoomFactor === 'function') {
      // 只应用一次缩放：把有效 CSS 宽度拉到 1100 以上，走控制台桌面栅格。
      // 不要改 webview 的盒模型/像素尺寸——会让 guest 拿到错误视口（内容只占顶部一条）。
      const applyZoom = () => {
        try { gwv.setZoomFactor(0.9); } catch (e) { /* ignore */ }
      };
      applyZoom();
      gwv.addEventListener('dom-ready', applyZoom);
    }

    // 设置入口
    const openers = ['#btnSettings', '#popSettings'];
    openers.forEach((sel) => {
      const el = $(sel);
      if (el) el.addEventListener('click', () => {
        showUserPop(false);
        openSettings('general');
      });
    });

    const popAppearance = $('#popAppearance');
    if (popAppearance) popAppearance.addEventListener('click', () => {
      showUserPop(false);
      openSettings('appearance');
    });

    const popLogs = $('#popLogs');
    if (popLogs) popLogs.addEventListener('click', () => {
      showUserPop(false);
      proxyClick('logToggle', '工作台');
    });

    const popQuit = $('#popQuit');
    if (popQuit) popQuit.addEventListener('click', async () => {
      try {
        await ipcRenderer.invoke('quit-app');
      } catch (e) {
        toast('退出失败，请手动关闭窗口');
      }
    });

    // 设置关闭
    const closeBtn = $('#closeSettings');
    if (closeBtn) closeBtn.addEventListener('click', closeSettings);
    const mask = $('#settingsMask');
    if (mask) {
      mask.addEventListener('click', (e) => {
        if (e.target === mask) closeSettings();
      });
    }

    // 设置导航
    $$('.snav .n').forEach((b) => {
      b.addEventListener('click', () => selectPanel(b.dataset.panel));
    });

    // 外观
    $$('.theme').forEach((t) => {
      t.addEventListener('click', () => {
        applyTheme(t.dataset.theme);
        toast('主题：' + (t.querySelector('.nm')?.textContent || ''));
      });
    });

    const swSideOpen = $('#swSideOpen');
    if (swSideOpen) {
      // 这一项是「启动时的默认状态」，改了不立刻折叠/展开，只影响下次启动
      swSideOpen.classList.toggle('on', store.get('sideOpenOnLaunch', true) !== false);
      swSideOpen.addEventListener('click', () => {
        const next = !swSideOpen.classList.contains('on');
        swSideOpen.classList.toggle('on', next);
        store.set('sideOpenOnLaunch', next);
        toast(next ? '下次启动时展开侧栏' : '下次启动时折叠侧栏');
      });
    }

    // 字体滑块
    const range = $('#fontRange');
    if (range) {
      range.addEventListener('input', () => applyFont(range.value));
    }

    // 待接入项
    $$('[data-pending]').forEach((el) => {
      el.addEventListener('click', () => toast(`「${el.dataset.pending}」需要主进程支持，下一版接入`));
    });

    // 通道按钮（代理到原有流程）
    const chWechatBtn = $('#chWechatBtn');
    if (chWechatBtn) chWechatBtn.addEventListener('click', () => proxyClick('wechatBindEntry', '微信绑定'));
    const ovBindWechat = $('#ovBindWechat');
    if (ovBindWechat) ovBindWechat.addEventListener('click', () => proxyClick('wechatBindEntry', '微信绑定'));
    const chDingBtn = $('#chDingBtn');
    if (chDingBtn) chDingBtn.addEventListener('click', () => proxyClick('dingtalkBindEntry', '钉钉绑定'));
    const ovBindDingtalk = $('#ovBindDingtalk');
    if (ovBindDingtalk) ovBindDingtalk.addEventListener('click', () => proxyClick('dingtalkBindEntry', '钉钉绑定'));

    // 概览快捷操作
    const ovOpenWorkspace = $('#ovOpenWorkspace');
    if (ovOpenWorkspace) ovOpenWorkspace.addEventListener('click', () => {
      enterRuntime('工作台');
      if (!$('#webviewContainer')?.classList.contains('show')) toast('运行时尚未就绪，请等待启动完成');
    });
    const ovOpenSettings = $('#ovOpenSettings');
    if (ovOpenSettings) ovOpenSettings.addEventListener('click', () => openSettings('general'));
    const ovOpenLogs = $('#ovOpenLogs');
    if (ovOpenLogs) ovOpenLogs.addEventListener('click', () => proxyClick('logToggle', '工作台'));
    const skOpenWorkspace = $('#skOpenWorkspace');
    if (skOpenWorkspace) skOpenWorkspace.addEventListener('click', () => {
      enterRuntime('工作台');
    });

    // 设置内其它入口
    const logOpenFromSettings = $('#logOpenFromSettings');
    if (logOpenFromSettings) logOpenFromSettings.addEventListener('click', () => {
      closeSettings();
      proxyClick('logToggle', '工作台');
    });
    const logExportFromSettings = $('#logExportFromSettings');
    if (logExportFromSettings) logExportFromSettings.addEventListener('click', () => {
      const btn = $('#logExport');
      if (btn) btn.click(); else toast('日志导出不可用');
    });
    const logRestart = $('#logRestart');
    const gwRestart = $('#gwRestart');
    [logRestart, gwRestart].forEach((btn) => {
      if (btn) btn.addEventListener('click', async () => {
        toast('正在重启网关…');
        try {
          await ipcRenderer.invoke('restart-gateway');
          toast('网关已重启');
        } catch (e) {
          toast('重启失败：' + e.message);
        }
      });
    });

    const aboutOpenLogs = $('#aboutOpenLogs');
    if (aboutOpenLogs) aboutOpenLogs.addEventListener('click', () => {
      closeSettings();
      proxyClick('logToggle', '工作台');
    });
    const aboutCopyUrl = $('#aboutCopyUrl');
    if (aboutCopyUrl) aboutCopyUrl.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(currentMainUrl() || '');
        toast('服务地址已复制');
      } catch (e) {
        toast('复制失败');
      }
    });

    // 修改服务地址 / 重新激活 → 走原激活流程
    ['#gwEditUrl', '#accEditUrl'].forEach((sel) => {
      const el = $(sel);
      if (el) el.addEventListener('click', () => {
        closeSettings();
        proxyClick('logToggle', '工作台');
      });
    });
    const accReactivate = $('#accReactivate');
    if (accReactivate) accReactivate.addEventListener('click', () => {
      closeSettings();
      proxyClick('logToggle', '工作台');
    });

    // 用户弹层
    const btnUser = $('#btnUser');
    if (btnUser) {
      btnUser.addEventListener('click', (e) => {
        e.stopPropagation();
        $('#morePop')?.classList.remove('show');
        showUserPop(!$('#userPop')?.classList.contains('show'));
      });
    }

    // 移动端浮窗：只保留一组悬停规则
    // （旧代码写死在 btnMobile 上，而那是已删除的自绘侧栏按钮，整块从未执行）
    const mobilePop = $('#mobilePop');
    if (mobilePop) {
      mobilePop.addEventListener('mouseenter', cancelMobileExit);
      // 离开就收，不留倒计时
      mobilePop.addEventListener('mouseleave', () => showMobile(false));
    }

    let lastUserActionAt = 0;

    // 动作分发：标题回传（主）与 jzai:// 协议（兜底）共用
    function handleConsoleAction(action) {
      // 除了显式打开移动端，其他动作一律先收掉二维码浮窗
      if (action !== 'mobile' && action !== 'mobile-hover' && action !== 'mobile-leave') {
        cancelMobileExit();
        showMobile(false);
      }
      if (action === 'guest-click') {
        showUserPop(false);
        morePop?.classList.remove('show');
        cancelMobileExit();
        showMobile(false);
        return;
      }
      if (action.indexOf('proxy/') === 0) {
        const url = decodeURIComponent(action.slice(6));
        const patch = url ? { proxyUrl: url, proxyMode: 'custom' } : { proxyUrl: '', proxyMode: 'direct' };
        ipcRenderer.invoke('app-prefs-set', patch).then((r) => {
          if (r && r.prefs) currentPrefs = r.prefs;
          toast(url ? '代理已保存' : '已恢复直连');
        }).catch(() => toast('保存失败'));
        return;
      }
      if (action.indexOf('pref/') === 0) {
        const parts = action.split('/');
        const key = parts[1];
        const value = parts[2] === '1';
        if (key) {
          ipcRenderer.invoke('app-prefs-set', { [key]: value }).then((r) => {
            if (r && r.prefs) currentPrefs = r.prefs;
          }).catch(() => {});
        }
        return;
      }
      if (action.indexOf('view/') === 0) {
        const name = action.slice(5);
        if (name === 'more') {
          renderMoreMenu();
          showUserPop(false);
          morePop?.classList.add('show');
          return;
        }
        showView(name);
        return;
      }
      if (action === 'settings') {
        openSettings('general');
        return;
      }
      if (action === 'more') {
        renderMoreMenu();
        showUserPop(false);
        mobilePinned = false;
        showMobile(false);
        morePop?.classList.add('show');
        return;
      }
      if (action === 'mobile-hover') {
        // 刚点过头像就不要再被手机图标的悬停定时器抢回来
        if (Date.now() - lastUserActionAt < 1500) return;
        showUserPop(false);
        morePop?.classList.remove('show');
        // 记住上次看的 tab：扫码时鼠标必然要移开，回来不该被拨回 App 配对
        selectMobileTab(mobileTab);
        cancelMobileExit();
        showMobile(true);
        return;
      }
      // 指针离开手机图标：给一段宽限让指针移到浮窗上。
      // 60ms 太短，图标到浮窗之间有两百多像素，浮窗会先消失、指针扑空。
      if (action === 'mobile-leave') {
        hideMobileSoon(320);
        return;
      }
      if (action === 'mobile') {
        showUserPop(false);
        morePop?.classList.remove('show');
        selectMobileTab(mobileTab);
        cancelMobileExit();
        showMobile(true);
        return;
      }
      if (action === 'native-dark' || action === 'native-light') {
        applyTheme(action === 'native-dark' ? 'dark' : 'light', { syncConsole: false });
        return;
      }
      if (action === 'theme') {
        const order = ['light', 'dark', 'system'];
        const next = order[(order.indexOf(themeMode) + 1) % order.length];
        applyTheme(next);
        toast('外观：' + (next === 'light' ? '浅色' : next === 'dark' ? '深色' : '跟随系统'));
        return;
      }
      if (action === 'user') {
        morePop?.classList.remove('show');
        lastUserActionAt = Date.now();
        mobilePinned = false;
        showMobile(false);
        showUserPop(true);
        // 悬停定时器可能在点击后才触发，再压两次
        setTimeout(() => showMobile(false), 80);
        setTimeout(() => showMobile(false), 400);
      }
    }

    // ① 页面标题变化：注入脚本设置 document.title = 'jzai|<action>|<nonce>'
    const gwvTitle = $('#gatewayWebview');
    if (gwvTitle && typeof gwvTitle.addEventListener === 'function') {
      gwvTitle.addEventListener('page-title-updated', (e) => {
        const title = (e && e.title) || '';
        if (title.indexOf('jzai|') !== 0) return;
        const action = title.split('|')[1] || '';
        if (action) handleConsoleAction(action);
      });
    }

    // ② 自定义协议（主进程 will-navigate 拦截），保留兜底
    try {
      ipcRenderer.on('console-action', (_e, action) => handleConsoleAction(action));
    } catch (e) {
      /* 旧版主进程没有该事件时忽略 */
    }

    // 移动端浮窗的两个 tab：App 配对 / 关联微信
    const mTabs = $$('#mobilePop .mt');
    let mobileTab = 'app';
    function selectMobileTab(name) {
      mTabs.forEach((x) => x.classList.toggle('on', x.dataset.mt === name));
      $$('#mobilePop .mgrp').forEach((g) => g.classList.toggle('on', g.dataset.grp === name));
      mobileTab = name === 'wechat' ? 'wechat' : 'app';
      // 两块二维码区域互斥显示：高度由外框锁死，切换时浮窗不会缩放
      $('#mQrBox')?.classList.toggle('on', name === 'app');
      $('#mWxQr')?.classList.toggle('on', name === 'wechat');
      if (name === 'app') {
        const hint = $('#mHint');
        if (hint) hint.textContent = '用手机扫描二维码完成配对';
        ensurePairQr();
        return;
      }
      renderWxQr();
      syncMobileHint();
      // 切到该 tab 且还没码时自动申请一次，省掉「先点绑定」这一步；
      // 通道状态未读到时先等一轮，避免网关启动过程中直接报错
      if (channelState.wechat === false && wxQr.phase === 'idle') startWxQr();
    }
    mTabs.forEach((t) => {
      t.addEventListener('click', (e) => {
        e.stopPropagation();
        selectMobileTab(t.dataset.mt);
      });
    });
    const mWxBind = $('#mWxBind');
    if (mWxBind) {
      mWxBind.addEventListener('click', (e) => {
        e.stopPropagation();
        // 二维码就在 tab 里出，不再收起浮窗去开通道弹窗
        if (wxQr.phase === 'loading') return;
        startWxQr();
      });
    }

    const swMobile = $('#swMobile');
    if (swMobile) {
      swMobile.addEventListener('click', () => {
        const on = swMobile.classList.toggle('on');
        toast(on ? '已允许移动设备远程连接' : '已停止移动设备连接');
      });
    }

    // 通道弹窗关闭按钮
    const closeChannel = $('#closeChannelMask');
    if (closeChannel) {
      closeChannel.addEventListener('click', () => {
        hideWeChatLogin();
        hideDingtalkLogin();
        const crumb = $('#crumb');
        if (crumb) crumb.textContent = '对话';
      });
    }
    const channelMask = $('#channelMask');
    if (channelMask) {
      channelMask.addEventListener('click', (e) => {
        if (e.target === channelMask) {
          hideWeChatLogin();
          hideDingtalkLogin();
        }
      });
    }

    // 点击空白关闭弹层
    document.addEventListener('click', (e) => {
      if ($('#userPop')?.classList.contains('show') && !e.target.closest('#userPop') && !e.target.closest('#btnUser')) {
        showUserPop(false);
        mobilePinned = false;
        showMobile(false);
      }
      if ($('#mobilePop')?.classList.contains('show') && !e.target.closest('#mobilePop') && !e.target.closest('#btnMobile')) {
        mobilePinned = false;
        showMobile(false);
      }
    });

    // 快捷键
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if ($('#webviewContainer')?.classList.contains('modal')) {
          closeWebviewModal();
          enterRuntime('对话');
          return;
        }
        if ($('#settingsMask')?.classList.contains('show')) {
          closeSettings();
          return;
        }
        showUserPop(false);
        $('#morePop')?.classList.remove('show');
      }
      if ((e.ctrlKey || e.metaKey) && e.key === ',') {
        e.preventDefault();
        openSettings('general');
      }
    });

    // 更多菜单：侧栏只留「新建 / 最近会话 / 所有会话」，其余页面收在这里
    const navMore = $('#navMore');
    const morePop = $('#morePop');
    const closeMore = () => morePop?.classList.remove('show');
    if (navMore && morePop) {
      navMore.addEventListener('click', (e) => {
        e.stopPropagation();
        const willShow = !morePop.classList.contains('show');
        showUserPop(false);
        if (willShow) {
          renderMoreMenu();
          placePopover(morePop, navMore);
        }
        morePop.classList.toggle('show', willShow);
      });
      const sfMore = $('#sfMore');
      if (sfMore) {
        sfMore.addEventListener('click', (e) => {
          e.stopPropagation();
          const willShow = !morePop.classList.contains('show');
          showUserPop(false);
          mobilePinned = false;
          showMobile(false);
          if (willShow) {
            renderMoreMenu();
            placePopover(morePop, sfMore);
          }
          morePop.classList.toggle('show', willShow);
        });
      }

      morePop.addEventListener('click', (e) => {
        const item = e.target.closest('[data-view]');
        if (item) {
          closeMore();
          showView(item.dataset.view);
          return;
        }
        if (e.target.closest('.mi2')) closeMore();
      });
      document.addEventListener('click', (e) => {
        if (!e.target.closest('#morePop') && !e.target.closest('#navMore')) closeMore();
      });
    }

    const btnSearch = $('#btnSearch');
    if (btnSearch) btnSearch.addEventListener('click', () => openConsoleSearch());
    const btnFilter = $('#btnFilter');
    if (btnFilter) btnFilter.addEventListener('click', () => openConsoleFilter());

    const btnAllSessions = $('#btnAllSessions');
    if (btnAllSessions) {
      btnAllSessions.addEventListener('click', () => {
        closeMore();
        showView('sessions');
      });
    }

    const moreMenuEditor = $('#moreMenuEditor');
    if (moreMenuEditor) {
      moreMenuEditor.addEventListener('click', () => {
        closeMore();
        openSettings('menu');
      });
    }

    // 用户菜单里的检查更新
    const popCheckUpdate = $('#popCheckUpdate');
    if (popCheckUpdate) {
      popCheckUpdate.addEventListener('click', () => {
        showUserPop(false);
        checkUpdate(true);
      });
    }

    // 更新提示
    const udLater = $('#udLater');
    if (udLater) udLater.addEventListener('click', () => {
      $('#updatePop')?.classList.remove('show');
      store.set('updateDismissed', Date.now());
    });
    const udGo = $('#udGo');
    if (udGo) udGo.addEventListener('click', async () => {
      if (udGo.dataset.busy === '1') return;
      udGo.dataset.busy = '1';
      udGo.textContent = '正在下载…';
      const onProgress = (_e, p) => {
        if (p && typeof p.percent === 'number') udGo.textContent = `下载中 ${p.percent}%`;
      };
      ipcRenderer.on('app-update-progress', onProgress);
      try {
        const r = await ipcRenderer.invoke('download-app-update');
        if (r && r.ok) {
          $('#updatePop')?.classList.remove('show');
          if (r.openError) {
            toast('安装包已下载，请手动运行：' + r.path);
          } else {
            toast('安装程序已启动，按向导完成更新');
          }
        } else {
          toast('下载失败：' + ((r && r.error) || '未知错误'));
        }
      } catch (e) {
        toast('下载失败：' + (e.message || '未知错误'));
      } finally {
        ipcRenderer.removeListener('app-update-progress', onProgress);
        udGo.dataset.busy = '';
        udGo.textContent = '立即更新';
      }
    });
    const udLog = $('#udLog');
    if (udLog) udLog.addEventListener('click', () => {
      const v = $('#updatePop')?.dataset.latestVersion || '';
      if (v) store.set('updateSkippedVersion', v);
      $('#updatePop')?.classList.remove('show');
      toast(v ? '已忽略 v' + v : '已关闭');
    });
    setTimeout(() => checkUpdate(false), 8000);

    // 工作目录
    const btnPickWorkDir = $('#btnPickWorkDir');
    if (btnPickWorkDir) {
      btnPickWorkDir.addEventListener('click', async () => {
        try {
          const picked = await ipcRenderer.invoke('select-workdir');
          if (!picked || !picked.success) {
            if (picked && picked.error && picked.error !== '用户取消选择') toast(picked.error);
            return;
          }
          const target = $('#setWorkDir');
          if (target) target.textContent = picked.path;
          // 与控制台写的是同一个配置项，只是入口不同
          try {
            await gwRequest('config.patch', { patch: { agents: { defaults: { workspace: picked.path } } } });
          } catch (first) {
            await gwRequest('config.patch', { agents: { defaults: { workspace: picked.path } } });
          }
          toast('工作目录已更新');
        } catch (e) {
          toast('保存失败：' + (e.message || '网关未就绪'));
        }
      });
    }

    // 更多功能入口（设置里的页面入口）
    $$('.rlinkv').forEach((b) => {
      b.addEventListener('click', () => {
        closeSettings();
        showView(b.dataset.view);
      });
    });

    const aboutCheckUpdate = $('#aboutCheckUpdate');
    if (aboutCheckUpdate) aboutCheckUpdate.addEventListener('click', () => checkUpdate(true));
    const gwLogOpen = $('#gwLogOpen');
    if (gwLogOpen) gwLogOpen.addEventListener('click', () => { closeSettings(); openConsolePage('logs'); });
    const gwSelfCheck = $('#gwSelfCheck');
    if (gwSelfCheck) gwSelfCheck.addEventListener('click', () => { closeSettings(); openConsolePage('logs'); });

    // 设置项搜索
    const setSearch = $('#setSearch');
    if (setSearch) {
      setSearch.addEventListener('input', () => {
        const q = setSearch.value.trim().toLowerCase();
        $$('.snav .n').forEach((b) => {
          b.style.display = (!q || (b.textContent || '').toLowerCase().includes(q)) ? '' : 'none';
        });
      });
      setSearch.addEventListener('keydown', (e) => {
        if (e.key !== 'Enter') return;
        const first = $$('.snav .n').find((b) => b.style.display !== 'none');
        if (first) selectPanel(first.dataset.panel);
      });
    }

    // 运行环境入口（合并控制台设置）
    $$('.rlink').forEach((b) => {
      b.addEventListener('click', () => {
        closeSettings();
        openConsoleSettings(b.dataset.tab);
      });
    });

    // 客户端偏好
    loadPrefs();



    // 独立设置窗口回传的状态变更（主题/字号/偏好/菜单/入口动作）
    try {
      ipcRenderer.on('settings-changed', (_e, msg) => {
        const payload = msg || {};
        if (payload.kind === 'theme') { applyTheme(payload.mode); return; }
        if (payload.kind === 'font') { applyFont(payload.size); return; }
        if (payload.kind === 'prefs') {
          loadPrefs();
          const wv = $('#gatewayWebview');
          if (wv) rewriteConsoleSidebar(wv);
          return;
        }
        if (payload.kind === 'menu') { applyMenuLayout(); return; }
        if (payload.kind === 'menu') { renderMoreMenu(); return; }
        if (payload.kind === 'open-log') { proxyClick('logToggle', '工作台'); return; }
        if (payload.kind === 'open-console') { openConsoleSettings('model-providers'); }
      });

      ipcRenderer.on('settings-open-channel', (_e, msg) => {
        const ch = msg && msg.channel;
        if (ch === 'wechat') proxyClick('wechatBindEntry', '微信绑定');
        else if (ch === 'dingtalk') proxyClick('dingtalkBindEntry', '钉钉绑定');
      });
    } catch (e) {
      /* 旧版主进程没有这些事件时忽略 */
    }

    // 数据填充与定时刷新
    refreshState();
    // 状态没必要 5 秒一刷：窗口在前台时 30 秒一次，切回前台补一次
    setInterval(() => {
      if (document.hidden) return;
      syncRuntimeInfo();
      refreshState();
    }, 30000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) refreshState();
    });
    setInterval(syncRuntimeInfo, 1000);
  }

  try {
    ipcRenderer.on('gateway-status', (_event, data) => {
      if (data && (data.status === 'running' || data.status === 'online')) markRuntimeReady();
    });
  } catch (e) {
    /* 旧版主进程没有该事件时忽略 */
  }

  // 主进程监听本地 transcript：发完消息立刻刷新侧栏，不用等轮询
  let sessionsChangedTimer = null;
  try {
    ipcRenderer.on('sessions-changed', () => {
      if (!pendingSessions.size) return;
      if (sessionsChangedTimer) clearTimeout(sessionsChangedTimer);
      sessionsChangedTimer = setTimeout(async () => {
        await loadSessionTitles(true);
        let changed = false;
        Array.from(pendingSessions).forEach((k) => {
          if (sessionTitles[k]) {
            pendingSessions.delete(k);
            if (store.get('draftSessionKey', '') === k) store.set('draftSessionKey', '');
            changed = true;
          }
        });
        if (!changed) return;
        await loadSideSessions();
        markSideActive(activeSessionKey);
        syncNewSessionCurrent();
      }, 150);
    });
  } catch (e) {
    /* 旧版主进程没有该事件时忽略 */
  }

  // 点进对话区（webview 拿到焦点）时收起所有浮层
  try {
    ipcRenderer.on('webview-focus', () => {
      showUserPop(false);
      $('#morePop')?.classList.remove('show');
      mobilePinned = false;
      showMobile(false);
    });
  } catch (e) {
    /* 旧版主进程没有该事件时忽略 */
  }

  document.addEventListener('DOMContentLoaded', init);
})();
