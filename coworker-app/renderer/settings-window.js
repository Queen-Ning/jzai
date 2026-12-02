/* ============================================================
   设置窗口（独立 BrowserWindow）
   - 与主窗口共用 .sc 结构与 settings.css
   - 数据全部走 IPC：prefs / gw-rpc / 工作目录 / 版本
   - 主题、字号、菜单等状态改动后广播给主窗口
   ============================================================ */
(() => {
  const { ipcRenderer } = require('electron');

  /* ---------------- 工具 ---------------- */
  const $ = (sel) => document.querySelector(sel);
  const $$ = (sel) => Array.from(document.querySelectorAll(sel));
  const text = (id, v) => {
    const el = document.getElementById(id);
    if (el) el.textContent = v == null ? '' : String(v);
  };

  /** 右侧值统一写入：空值用「未设置」并弱化，不再显示孤立的破折号 */
  function setVal(id, value, emptyText) {
    const el = document.getElementById(id);
    if (!el) return;
    const raw = value == null ? '' : String(value).trim();
    const has = raw !== '' && raw !== '—';
    el.textContent = has ? raw : (emptyText || '未设置');
    el.classList.toggle('is-empty', !has);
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
        /* 隐私模式下忽略 */
      }
    }
  };

  function toast(message) {
    let el = document.getElementById('swToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'swToast';
      el.className = 'sw-toast';
      document.body.appendChild(el);
    }
    el.textContent = message;
    el.classList.add('show');
    clearTimeout(el.__timer);
    el.__timer = setTimeout(() => el.classList.remove('show'), 2200);
  }

  /* ---------------- 网关 RPC（走主进程转发） ---------------- */
  async function gw(method, params) {
    const res = await ipcRenderer.invoke('gw-rpc', { method, params: params || {} });
    if (!res || res.ok !== true) {
      const err = new Error((res && res.error) || '网关未响应');
      err.retryable = !!(res && res.retryable);
      throw err;
    }
    return res.payload;
  }

  async function gwRetry(method, params, times = 3) {
    let last = null;
    for (let i = 0; i < times; i += 1) {
      try {
        return await gw(method, params);
      } catch (e) {
        last = e;
        const retriable = e.retryable || /starting|retry shortly|not ready|重试/i.test(e.message || '');
        if (!retriable || i === times - 1) throw e;
        await new Promise((r) => setTimeout(r, 800));
      }
    }
    throw last;
  }

  /* ---------------- 状态 ---------------- */
  const PANEL_TITLES = {
    general: '通用',
    channels: '助理',
    agent: 'AI 员工',
    models: '模型',
    gateway: '连接与网关',
    mcp: 'MCP 服务',
    appearance: '外观',
    logs: '日志',
    account: '账号',
    about: '关于'
  };

  const MENU_ITEMS = [
    { key: 'overview', name: '概览', fixed: true },
    { key: 'cron', name: '定时任务' },
    { key: 'board', name: '工作台' },
    { key: 'usage', name: '用量' },
    { key: 'agents', name: '智能体' },
    { key: 'instances', name: '实例' },
    { key: 'nodes', name: '节点' },
    { key: 'plugins', name: '插件' },
    { key: 'activity', name: '活动' },
    { key: 'dreams', name: '梦境' }
  ];

  let prefs = {};
  let themeMode = store.get('theme', 'system');
  let channelState = { wechat: null, ding: null };
  let accountState = null;

  /* ---------------- 主题 ---------------- */
  const mq = window.matchMedia('(prefers-color-scheme: dark)');

  function applyTheme(mode, notify) {
    themeMode = mode;
    store.set('theme', mode);
    const dark = mode === 'dark' || (mode === 'system' && mq.matches);
    document.body.classList.toggle('dark', dark);
    ipcRenderer.invoke('settings-window-theme', { dark }).catch(() => {});
    $$('#segTheme button').forEach((b) => b.classList.toggle('on', b.dataset.theme === mode));
    if (notify) {
      ipcRenderer.invoke('settings-changed', { kind: 'theme', mode }).catch(() => {});
    }
  }

  mq.addEventListener('change', () => {
    if (themeMode === 'system') applyTheme('system', true);
  });

  /* ---------------- 面板切换 ---------------- */
  /** 与主窗口一致的缩放档位 */
  const FONT_ZOOM = { 1: 0.92, 3: 1, 5: 1.12 };

  function applyFontZoom(size) {
    // 用 data-font 驱动字号变量，不用 zoom：
    // zoom 会改变元素的布局尺寸，flex 容器（.sc）会算出重叠和溢出
    const v = Number(size) || 3;
    document.body.dataset.font = String(v);
  }

  function selectPanel(name) {
    const key = PANEL_TITLES[name] ? name : 'general';
    $$('#scNav .n').forEach((b) => b.classList.toggle('on', b.dataset.panel === key));
    $$('.sc-pane').forEach((p) => p.classList.toggle('on', p.id === 'sc-' + key));
    text('scTitle', PANEL_TITLES[key]);
    const panes = $('.sc-panes');
    if (panes) panes.scrollTop = 0;
    location.hash = key;
    if (key === 'agent') loadAgentPanel().catch(() => {});
    if (key === 'channels') {
      loadChannels().catch(() => {});
      loadConfigSnapshot(true).then(() => renderChannelCards()).catch(() => {});
    }
    if (key === 'models') loadModelPanel().catch(() => {});
    if (CFG_PAGES[key]) loadCfgPage(key).catch(() => {});
  }

  /* ---------------- 通用配置树渲染 ----------------
     原生设置页本质是配置树的可视化编辑，这里按节点递归渲染：
     标量 → 输入框/开关，对象 → 分组，数组 → 只读标签。
     改动按 data-cfg-path 收集，一次 config.patch 提交。
  -------------------------------------------------------- */
  const CFG_LABELS = {
    model: '模型', workspace: '工作目录', maxConcurrent: '并发上限', memorySearch: '记忆检索',
    port: '端口', bind: '绑定地址', mode: '模式', token: '令牌', auth: '鉴权',
    enabled: '启用', clientId: 'Client ID', clientSecret: 'Client Secret',
    dmPolicy: '私聊策略', groupPolicy: '群聊策略', allowFrom: '允许来源',
    groupReplyMode: '群回复格式', requireMention: '需要 @ 提及',
    servers: '服务列表', transport: '传输方式', url: '地址', headers: '请求头',
    provider: '提供方', remote: '远程配置', apiKey: 'API Key', baseUrl: 'Base URL',
    appId: 'App ID', appSecret: 'App Secret', encryptKey: 'Encrypt Key',
    allow: '允许的工具', dmScope: '私聊范围', reset: '重置策略', idleMinutes: '空闲分钟数',
    defaults: '默认配置', agents: 'AI 员工', channels: '渠道', gateway: '网关',
    mcp: 'MCP', plugins: '插件', session: '会话', meta: '元信息', tools: '工具',
  };

  const CFG_SECRET = /(secret|token|apikey|password|apiKey)/i;

  function cfgLabel(k) {
    return CFG_LABELS[k] || k.replace(/([A-Z])/g, ' $1').replace(/^./, (c) => c.toUpperCase());
  }

  function setDeep(obj, parts, value) {
    let cur = obj;
    parts.forEach((p, i) => {
      if (i === parts.length - 1) cur[p] = value;
      else {
        if (!cur[p] || typeof cur[p] !== 'object') cur[p] = {};
        cur = cur[p];
      }
    });
  }

  function cfgSection(title) {
    const d = document.createElement('div');
    d.className = 'cfg-group';
    d.textContent = title;
    return d;
  }

  function cfgRow(label, hint) {
    const row = document.createElement('div');
    row.className = 'srow';
    const txt = document.createElement('div');
    txt.className = 'txt';
    const lab = document.createElement('div');
    lab.className = 'lab';
    lab.textContent = label;
    txt.appendChild(lab);
    if (hint) {
      const h = document.createElement('div');
      h.className = 'hint2';
      h.textContent = hint;
      txt.appendChild(h);
    }
    row.appendChild(txt);
    return row;
  }

  /** 单个字段 */
  function renderCfgField(root, key, val, path) {
    const p = path ? `${path}.${key}` : key;

    if (Array.isArray(val)) {
      const row = cfgRow(cfgLabel(key), p);
      const input = document.createElement('input');
      input.className = 'inp';
      input.value = val.join(', ');
      input.dataset.cfgPath = p;
      input.dataset.cfgType = 'array';
      input.dataset.cfgOrig = JSON.stringify(val);
      input.placeholder = '多个值用逗号分隔';
      row.appendChild(input);
      root.appendChild(row);
      return;
    }

    if (val && typeof val === 'object') {
      root.appendChild(cfgSection(cfgLabel(key)));
      renderCfgInto(root, val, p, 1);
      return;
    }

    const isBool = typeof val === 'boolean';
    const isNum = typeof val === 'number';
    const row = cfgRow(cfgLabel(key));
    row.title = p;

    if (isBool) {
      const sw = document.createElement('button');
      sw.type = 'button';
      sw.className = 'switch' + (val ? ' on' : '');
      sw.setAttribute('role', 'switch');
      sw.setAttribute('aria-checked', val ? 'true' : 'false');
      sw.dataset.cfgPath = p;
      sw.dataset.cfgType = 'bool';
      sw.dataset.cfgOrig = String(val);
      sw.addEventListener('click', () => {
        const on = !sw.classList.contains('on');
        sw.classList.toggle('on', on);
        sw.setAttribute('aria-checked', on ? 'true' : 'false');
      });
      row.appendChild(sw);
    } else {
      const input = document.createElement('input');
      input.className = 'inp';
      input.type = CFG_SECRET.test(key) ? 'password' : (isNum ? 'number' : 'text');
      input.value = val === null || val === undefined ? '' : String(val);
      input.dataset.cfgPath = p;
      input.dataset.cfgType = isNum ? 'number' : 'string';
      input.dataset.cfgOrig = String(val);
      row.appendChild(input);
    }
    root.appendChild(row);
  }

  function renderCfgInto(root, obj, path, depth, opts) {
    const o = opts || {};
    const hide = o.hide || [];
    // hide 里的字段完全不渲染：渠道的 enabled 不再暴露给用户，保存时自动置 true
    const keys = Object.keys(obj).filter((k) => !hide.includes(k));
    if (!o.basic) {
      keys.forEach((k) => renderCfgField(root, k, obj[k], path));
      return;
    }
    // 常用字段平铺，其余折到「高级设置」里
    const basic = keys.filter((k) => o.basic.includes(k));
    const rest = keys.filter((k) => !o.basic.includes(k));
    basic.forEach((k) => renderCfgField(root, k, obj[k], path));
    if (!rest.length) return;

    const det = document.createElement('details');
    det.className = 'cfg-adv';
    const sum = document.createElement('summary');
    sum.textContent = '高级设置';
    det.appendChild(sum);
    rest.forEach((k) => renderCfgField(det, k, obj[k], path));
    root.appendChild(det);
  }

  function collectCfgPatch(rootEl, opts) {
    const force = !!(opts && opts.force);
    const patch = {};
    let count = 0;
    rootEl.querySelectorAll('[data-cfg-path]').forEach((el) => {
      let cur;
      let orig = el.dataset.cfgOrig;
      if (el.dataset.cfgType === 'bool') {
        cur = el.classList.contains('on');
        orig = String(el.dataset.cfgOrig) === 'true';
      } else if (el.dataset.cfgType === 'number') {
        cur = Number(el.value);
        orig = Number(el.dataset.cfgOrig);
      } else if (el.dataset.cfgType === 'array') {
        cur = el.value.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
        if (!force && JSON.stringify(cur) === el.dataset.cfgOrig) return;
        setDeep(patch, el.dataset.cfgPath.split('.'), cur);
        count += 1;
        return;
      } else {
        cur = el.value;
      }
      if (!force && cur === orig) return;
      setDeep(patch, el.dataset.cfgPath.split('.'), cur);
      count += 1;
    });
    return count ? patch : null;
  }

  const CFG_PAGES = {
    channels: 'channels',
    gateway: 'gateway',
    mcp: 'mcp',
  };

  /** 各渠道的常用字段，其余折进「高级设置」 */
  const CHANNEL_BASIC = {
    'dingtalk-connector': ['clientId', 'clientSecret'],
    feishu: ['appId', 'appSecret'],
    'openclaw-weixin': ['enabled'],
  };

  /** 渠道没有开关：填了 ID / Secret 就生效，保存时自动置 enabled */
  const CHANNEL_NO_SWITCH = ['dingtalk-connector', 'feishu'];

  /** 渠道图标：品牌色圆角块 + 白色 logo（路径取自图标库，内联以离线可用） */
  const CHANNEL_ICONS = {
    wechat: `<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="13" fill="#07C160"/><g transform="translate(9 9) scale(1.25)" fill="#fff"><path fill="currentColor" d="M8.691 2.188C3.891 2.188 0 5.476 0 9.53c0 2.212 1.17 4.203 3.002 5.55a.59.59 0 0 1 .213.665l-.39 1.48c-.019.07-.048.141-.048.213c0 .163.13.295.29.295a.33.33 0 0 0 .167-.054l1.903-1.114a.86.86 0 0 1 .717-.098a10.2 10.2 0 0 0 2.837.403c.276 0 .543-.027.811-.05c-.857-2.578.157-4.972 1.932-6.446c1.703-1.415 3.882-1.98 5.853-1.838c-.576-3.583-4.196-6.348-8.596-6.348M5.785 5.991c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178A1.17 1.17 0 0 1 4.623 7.17c0-.651.52-1.18 1.162-1.18zm5.813 0c.642 0 1.162.529 1.162 1.18a1.17 1.17 0 0 1-1.162 1.178a1.17 1.17 0 0 1-1.162-1.178c0-.651.52-1.18 1.162-1.18m5.34 2.867c-1.797-.052-3.746.512-5.28 1.786c-1.72 1.428-2.687 3.72-1.78 6.22c.942 2.453 3.666 4.229 6.884 4.229c.826 0 1.622-.12 2.361-.336a.72.72 0 0 1 .598.082l1.584.926a.3.3 0 0 0 .14.047c.134 0 .24-.111.24-.247c0-.06-.023-.12-.038-.177l-.327-1.233a.6.6 0 0 1-.023-.156a.49.49 0 0 1 .201-.398C23.024 18.48 24 16.82 24 14.98c0-3.21-2.931-5.837-6.656-6.088V8.89c-.135-.01-.27-.027-.407-.03zm-2.53 3.274c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983a.976.976 0 0 1-.969-.983c0-.542.434-.982.97-.982zm4.844 0c.535 0 .969.44.969.982a.976.976 0 0 1-.969.983a.976.976 0 0 1-.969-.983c0-.542.434-.982.969-.982"/></g></svg>`,
    dingtalk: `<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="13" fill="#1E9BFF"/><g fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="m27.36 28.8l-1.58 5.64h4.68l-2.7 8.84l9.87-12.5h-4.7l5.86-10.07a3.44 3.44 0 0 0-1.68-4.91l-27-11a1 1 0 0 0-1.38.89c-.16 5.73 3 7.94 4.07 8.33s13.51 5 13.51 5l-14.51-3.2a.5.5 0 0 0-.59.64c.63 2 2.54 6.89 6 7l9.12.29l-9.55 1.4a.5.5 0 0 0-.37.74c.89 1.54 3.43 5.11 7.24 4.11Z"/></g></svg>`,
    feishu: `<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="13" fill="#3370FF"/><g fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M20.12 28.112c3.334-2.18 6.279-4.534 9.221-7.697c3.538-3.802 10.864-3.89 14.159-1.688c-3.386 3.143-2.997 7.08-7.319 11.119C29.47 36.118 11.164 24.712 4.5 17.303v17.043c4.117 4.107 11.46 6.126 18.383 4.537c5.687-1.306 12.034-5.238 15.618-11.771"/><path d="M33.785 17.818c-.914-3.107-2.318-6.53-5.163-9.243H10.324c6.318 4.154 11.51 10.398 14.352 16.127"/></g></svg>`,
    wecom: `<svg viewBox="0 0 48 48" aria-hidden="true"><rect width="48" height="48" rx="13" fill="#0F6FDE"/><g fill="none" stroke="#fff" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M34.445 19.721c-.815-6.302-7.03-11.07-14.43-11.071c-8.017 0-14.517 5.57-14.517 12.442v.002c.005 3.548 1.778 6.926 4.872 9.284l-.78 5.359l5.842-2.865c1.476.43 3.024.655 4.584.664c1.267 0 2.53-.143 3.754-.424"/><path d="M33.277 26.91c-.249-.057-.492-.276-.71-.494a2.231 2.231 0 1 1 3.156-3.155c.217.217.436.46.494.709c.07.297.072.611.151.913c.366 1.391 1.29 2.687 1.914 3.309c.336.334.395.736.174.957s-.624.163-.958-.173c-.621-.625-1.917-1.548-3.308-1.914c-.302-.08-.616-.082-.913-.151m-1.233 11.076c.058.249.277.492.494.71a2.231 2.231 0 1 0 3.155-3.156c-.217-.217-.46-.436-.709-.494c-.297-.07-.61-.072-.913-.151c-1.39-.367-2.687-1.29-3.308-1.914c-.334-.336-.736-.395-.958-.174c-.22.222-.162.624.174.958c.625.621 1.547 1.917 1.914 3.308c.08.302.081.616.15.913Zm6.154-7.862c.058-.249.277-.492.495-.71a2.231 2.231 0 1 1 3.155 3.156c-.217.217-.46.436-.709.494c-.297.07-.611.072-.913.152c-1.391.366-2.687 1.289-3.308 1.913c-.334.336-.737.395-.958.174s-.162-.624.174-.958c.624-.62 1.547-1.917 1.913-3.308c.08-.302.082-.616.152-.913Zm-11.076-1.233c-.249.058-.492.277-.71.495a2.231 2.231 0 1 0 3.156 3.155c.217-.218.436-.46.494-.71c.07-.297.072-.61.151-.912c.367-1.392 1.29-2.688 1.914-3.309c.336-.334.395-.736.174-.958c-.221-.22-.624-.162-.958.174c-.62.625-1.917 1.547-3.308 1.914c-.302.08-.616.081-.913.15"/></g></svg>`,
  };

  const CHANNEL_DEFS = [
    {
      id: 'openclaw-weixin', name: '微信助理', icon: 'wechat', bind: 'wechat',
      desc: '通过微信直接下发指令，结果实时回传微信聊天窗口。',
    },
    {
      id: 'dingtalk-connector', name: '钉钉机器人', icon: 'dingtalk', bind: 'ding',
      desc: '接入钉钉机器人，成员可在群聊中直接与 AI 员工对话。',
    },
    {
      id: 'feishu', name: '飞书机器人', icon: 'feishu', bind: '',
      desc: '接入飞书机器人，成员可在群聊中直接与 AI 员工对话。',
      // 还没配置过时给一份空白表单，直接填 App ID / Secret
      scaffold: { enabled: true, appId: '', appSecret: '' },
      // 新增渠道要重启网关才会加载
      needsRestart: true,
    },
    {
      id: 'wecom-connector', name: '企业微信机器人', icon: 'wecom', bind: '',
      desc: '在企业微信群 @ 机器人下发任务，全员共享执行结果。',
      disabled: true,
    },
  ];

  /** 渠道是否接上了：微信看扫码绑定，其余看 ID + Secret 是否齐全 */
  function isChannelConnected(def) {
    if (def.bind === 'wechat') return !!channelState.wechat;
    const node = (cfgCache.channels || {})[def.id] || {};
    if (CHANNEL_NO_SWITCH.includes(def.id)) {
      return !!((node.clientId || node.appId) && (node.clientSecret || node.appSecret));
    }
    return !!node.enabled;
  }

  /** 取消连接：清空凭证即可，渠道本身不关（关了会触发插件注销渠道） */
  function disconnectChannel(def) {
    showUnbindConfirm(async () => {
      const node = (cfgCache.channels || {})[def.id] || {};
      const fields = ['clientId', 'clientSecret', 'appId', 'appSecret'].filter((k) => node[k] !== undefined);
      const patch = { channels: { [def.id]: {} } };
      fields.forEach((k) => { patch.channels[def.id][k] = ''; });

      // 先本地生效：config.patch 要好几秒，不能让人点完等在那儿
      commitCfgCache(patch);
      renderChannelCards();
      toast('已解绑');

      patchConfig(patch, '解绑 ' + def.name).catch((e) => {
        toast('解绑失败：' + (e.message || '未知错误'));
        // 失败回滚显示：重新读一次文件
        loadConfigSnapshot(true).then(() => renderChannelCards()).catch(() => {});
      });
    });
  }

  /** HTML 属性转义 */
  function escAttr(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  }

  /** 解绑确认：和卡片上的「取消连接」配套 */
  function showUnbindConfirm(onOk) {
    showScModal('确认解绑', (body) => {
      body.innerHTML = '<div class="dt-confirm">解绑后当前配置将失效，如需使用请重新绑定。</div>';
      return async () => {
        $('#scModal')?.classList.remove('show');
        await onOk();
      };
    }, { saveText: '解绑' });
  }

  /** 钉钉：先验凭据再保存，失败把原因留在浮窗里 */
  function openDingtalkModal(def) {
    showScModal('连接钉钉', (body) => {
      const node = (cfgCache.channels || {})[def.id] || {};
      body.innerHTML = `
        <div class="dt-fields">
          <label class="dt-lab" for="dtKey">钉钉 App Key</label>
          <input class="inp" id="dtKey" autocomplete="off" placeholder="请输入" value="${escAttr(node.clientId || '')}">
          <label class="dt-lab" for="dtSecret">钉钉 App Secret</label>
          <input class="inp" id="dtSecret" type="password" autocomplete="off" placeholder="请输入" value="${escAttr(node.clientSecret || '')}">
        </div>
        <div class="dt-err" id="dtErr" hidden></div>
      `;

      const errEl = body.querySelector('#dtErr');
      const showErr = (msg) => { errEl.hidden = false; errEl.textContent = msg; };
      const hideErr = () => { errEl.hidden = true; errEl.textContent = ''; };

      return async () => {
        const key = (body.querySelector('#dtKey').value || '').trim();
        const secret = (body.querySelector('#dtSecret').value || '').trim();
        if (!key || !secret) { showErr('请填写 App Key 和 App Secret'); return; }
        hideErr();

        const btn = $('#scModal .sc-modal-ft .solid');
        const label = btn ? btn.textContent : '连接';
        if (btn) { btn.disabled = true; btn.textContent = '验证中…'; }
        const r = await ipcRenderer.invoke('test-dingtalk-auth', { clientId: key, clientSecret: secret })
          .catch((e) => ({ ok: false, error: e.message }));
        if (!r || !r.ok) {
          if (btn) { btn.disabled = false; btn.textContent = label; }
          showErr('鉴权失败，请检查 App Key、App Secret 或机器人凭据是否正确，并确认应用机器人能力已启用。'
            + (r && r.error ? '（' + r.error + '）' : ''));
          return;
        }
        if (btn) btn.textContent = '连接中…';
        try {
          await patchConfig({ channels: { [def.id]: { clientId: key, clientSecret: secret, enabled: true } } }, '连接钉钉');
        } catch (e) {
          if (btn) { btn.disabled = false; btn.textContent = label; }
          showErr('保存失败：' + (e.message || '未知错误'));
          return;
        }
        $('#scModal')?.classList.remove('show');
        renderChannelCards();

        // 渠道曾因为关闭被插件注销过，配置写进去也不会自己回来。
        // 保存后确认它还在注册表里，不在就重启网关（约 10 秒）。
        let registered = true;
        try {
          const st = await gwRetry('channels.status', {}, 1);
          registered = !!((st && st.channelOrder) || []).includes(def.id);
        } catch (e) { /* 查不到就当正常，别误伤 */ }

        if (!registered) {
          toast('钉钉渠道未加载，正在重启网关…');
          ipcRenderer.invoke('restart-gateway').catch(() => {});
          setTimeout(() => {
            loadChannels().catch(() => {});
            loadConfigSnapshot(true).then(() => renderChannelCards()).catch(() => {});
          }, 12000);
          return;
        }

        toast('钉钉已连接');
      };
    }, { saveText: '连接' });
  }

  function renderChannelCards() {
    const box = $('#chCards');
    if (!box) return;
    box.innerHTML = '';
    CHANNEL_DEFS.forEach((def) => {
      const card = document.createElement('div');
      card.className = 'sc-card' + (def.disabled ? ' sc-card--off' : '');

      const hd = document.createElement('div');
      hd.className = 'sc-card__hd';

      const ico = document.createElement('span');
      ico.className = 'sc-card__ico';
      ico.innerHTML = CHANNEL_ICONS[def.icon] || '';
      hd.appendChild(ico);

      const title = document.createElement('span');
      title.className = 'sc-card__title';

      const nm = document.createElement('span');
      nm.className = 'sc-card__nm';
      nm.textContent = def.name;
      title.appendChild(nm);

      hd.appendChild(title);

      if (def.disabled) {
        const soon = document.createElement('span');
        soon.className = 'sc-soon';
        soon.textContent = '即将支持';
        hd.appendChild(soon);
      } else {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'sc-connect';
        const connected = isChannelConnected(def);
        // 微信的绑定关系在微信侧，按钮只做扫码入口，不提供取消
        btn.textContent = (connected && def.bind !== 'wechat') ? '取消连接' : '连接';
        if (def.bind === 'wechat') {
          btn.addEventListener('click', () => openWechatModal());
        } else if (connected) {
          btn.addEventListener('click', () => disconnectChannel(def));
        } else {
          btn.addEventListener('click', async () => {
            // 飞书插件不随包分发，第一次点的时候才下载。
            // 主进程没这个通道（旧进程）时按已安装处理，先让配置浮窗能打开。
            if (def.id === 'feishu') {
              let st = null;
              try {
                st = await ipcRenderer.invoke('feishu-plugin-status');
              } catch (e) {
                st = null;
              }
              if (st && st.ok && !st.installed) {
                installFeishuPluginWithUi();
                return;
              }
            }
            openChannelModal(def);
          });
        }
        hd.appendChild(btn);
      }

      const desc = document.createElement('div');
      desc.className = 'sc-card__desc';
      let descText = def.desc;
      if (CHANNEL_NO_SWITCH.includes(def.id)) {
        const node = (cfgCache.channels || {})[def.id] || {};
        const hasCred = !!((node.clientId || node.appId) && (node.clientSecret || node.appSecret));
        if (!hasCred) {
          const fields = def.id === 'feishu' ? 'App ID / App Secret' : 'Client ID / Client Secret';
          descText = def.desc + ' 填写 ' + fields + ' 后连接到具体机器人。';
        }
      }
      desc.textContent = descText;

      card.appendChild(hd);
      card.appendChild(desc);
      box.appendChild(card);
    });
  }

  /**
   * 保存后确认渠道是否真的加载了。
   * 渠道配置只做热重载（restart-channel），网关本身一直在，所以静默探一次 status 就够；
   * 探不到才说明网关真在重启，这时才提示，别一上来就喊"正在重启网关"。
   */
  function confirmChannelReload(tries) {
    const n = tries || 0;
    setTimeout(async () => {
      try {
        const st = await gwRetry('status', {}, 1);
        if (!st) throw new Error('网关无响应');
        renderChannelCards();
      } catch (e) {
        if (n < 8) {
          confirmChannelReload(n + 1);
        } else {
          toast('连接较慢，配置会在恢复后自动生效');
        }
      }
    }, n === 0 ? 1200 : 2000);
  }

  /** 设置窗口内的浮窗：标题 + 内容 + 保存/取消，footer:false 时只留关闭 */
  function showScModal(title, build, opts) {
    let mask = $('#scModal');
    if (!mask) {
      mask = document.createElement('div');
      mask.id = 'scModal';
      mask.className = 'sc-modal';

      const box = document.createElement('div');
      box.className = 'sc-modal-box';

      const hd = document.createElement('header');
      hd.className = 'sc-modal-hd';
      const t = document.createElement('b');
      const x = document.createElement('button');
      x.type = 'button';
      x.className = 'sc-modal-x';
      x.textContent = '×';
      x.addEventListener('click', () => mask.classList.remove('show'));
      hd.appendChild(t);
      hd.appendChild(x);

      const body = document.createElement('div');
      body.className = 'sc-modal-body';

      const ft = document.createElement('footer');
      ft.className = 'sc-modal-ft';
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.className = 'sbtn';
      cancel.textContent = '取消';
      cancel.addEventListener('click', () => mask.classList.remove('show'));
      const save = document.createElement('button');
      save.type = 'button';
      save.className = 'sbtn solid';
      save.textContent = '保存';
      ft.appendChild(cancel);
      ft.appendChild(save);

      box.appendChild(hd);
      box.appendChild(body);
      box.appendChild(ft);
      mask.appendChild(box);
      document.body.appendChild(mask);
    }

    const hdText = mask.querySelector('.sc-modal-hd b');
    const body = mask.querySelector('.sc-modal-body');
    const saveBtn = mask.querySelector('.sc-modal-ft .solid');
    const ft = mask.querySelector('.sc-modal-ft');

    hdText.textContent = title;
    body.innerHTML = '';
    if (ft) ft.style.display = (opts && opts.footer === false) ? 'none' : 'flex';
    // 按钮文案按场景定制：渠道用「连接」，解绑用「解绑」
    const saveBtnEl = mask.querySelector('.sc-modal-ft .solid');
    const cancelBtnEl = mask.querySelector('.sc-modal-ft .sbtn:not(.solid)');
    if (saveBtnEl) {
      saveBtnEl.textContent = (opts && opts.saveText) || '保存';
      saveBtnEl.disabled = false;
    }
    if (cancelBtnEl) cancelBtnEl.textContent = (opts && opts.cancelText) || '取消';

    const collect = build(body);
    mask.classList.add('show');

    saveBtn.onclick = async () => {
      if (saveBtn.disabled) return;
      saveBtn.disabled = true;
      try {
        await collect();
      } catch (e) {
        toast('保存失败：' + (e.message || '未知错误'));
      } finally {
        saveBtn.disabled = false;
      }
    };
  }

  /** 微信扫码：走真实的微信登录流程，二维码由主进程广播过来 */
  let wechatListeners = [];

  function clearWechatListeners() {
    wechatListeners.forEach(([ch, fn]) => {
      try { ipcRenderer.removeListener(ch, fn); } catch (e) { /* ignore */ }
    });
    wechatListeners = [];
  }

  function onWechat(channel, fn) {
    ipcRenderer.on(channel, fn);
    wechatListeners.push([channel, fn]);
  }

  async function openWechatModal() {
    clearWechatListeners();
    showScModal('微信助理 · 扫码连接', (body) => {
      body.innerHTML = '<div class="sc-qr-wrap"><div class="sc-skel-qr"></div><p class="sc-qr-tip">正在打开微信登录…</p></div>';
      const wrap = body.querySelector('.sc-qr-wrap');
      const paint = (html) => {
        // 浮窗可能已经被关掉，写之前确认还在 DOM 里
        if (document.body.contains(wrap)) wrap.innerHTML = html;
      };

      onWechat('wechat-login-qrcode', (_e, payload) => {
        const src = typeof payload === 'string'
          ? payload
          : (payload && (payload.dataUrl || payload.url)) || '';
        if (!src) return;
        paint('<img src="' + src + '" alt="微信登录二维码" /><p class="sc-qr-tip">用微信扫描二维码，完成绑定后自动刷新</p>');
      });
      onWechat('wechat-login-success', () => {
        paint('<div class="mp-qr-holder">绑定成功，可以关闭这个窗口了</div>');
        loadChannels();
      });
      onWechat('wechat-login-error', (_e, p) => {
        paint('<div class="mp-qr-holder">登录失败：' + ((p && p.error) || '未知错误') + '</div>');
      });
      onWechat('wechat-login-timeout', () => {
        paint('<div class="mp-qr-holder">二维码已过期，请重新打开</div>');
      });

      (async () => {
        const r = await ipcRenderer.invoke('wechat-login').catch((e) => ({ success: false, error: e.message }));
        if (r && r.success === false) {
          paint('<div class="mp-qr-holder">' + (r.error || '无法打开微信登录') + '</div>');
        }
      })();

      return async () => {};
    }, { footer: false });
  }

  /** 通用骨架屏：任何等网关的地方都先用它占位，别让界面干等 */
  function skeletonRows(count) {
    const rows = [];
    for (let i = 0; i < (count || 5); i += 1) {
      rows.push(`<div class="sc-skel-row">
        <div class="sc-skel-left"><i class="sc-skel-bar" style="width:${58 + i * 7}%"></i><i class="sc-skel-bar sm" style="width:${36 + i * 5}%"></i></div>
        <i class="sc-skel-input"></i>
      </div>`);
    }
    return `<div class="sc-skel">${rows.join('')}</div>`;
  }

  /** 飞书插件按需下载：浮窗先出，下载在后台跑 */
  function installFeishuPluginWithUi() {
    showScModal('飞书插件安装', (body) => {
      body.innerHTML = '<div class="cfg-empty">正在下载飞书插件（约 6 MB），首次安装需要一点时间…</div>'
        + skeletonRows(3);
      (async () => {
        const r = await ipcRenderer.invoke('ensure-feishu-plugin').catch((e) => ({
          ok: false, error: /No handler/i.test(e.message || '') ? '当前客户端版本不支持自动安装，请升级客户端后重试' : (e.message || '未知错误'),
        }));
        if (!r || !r.ok) {
          body.innerHTML = '<div class="cfg-empty">安装失败：' + ((r && r.error) || '未知错误') + '</div>';
          return;
        }
        body.innerHTML = '<div class="cfg-empty">插件已安装完成。</div>'
          + '<div class="cfg-empty">飞书渠道要重启网关才会加载；重启后再点「配置」填写 App ID / App Secret。</div>';
      })();
      return async () => {};
    }, { footer: false });
  }

  function openChannelModal(def) {
    if (def.id === 'dingtalk-connector') {
      openDingtalkModal(def);
      return;
    }
    showScModal(def.name + ' 配置', (body) => {
      const paint = () => {
        let node = (cfgCache.channels || {})[def.id];
        // 用默认表单补齐缺失字段：平台只下发 enabled 时，App ID / Secret 也要能填
        if (def.scaffold) {
          const base = JSON.parse(JSON.stringify(def.scaffold));
          node = Object.assign(base, node && typeof node === 'object' ? node : {});
        }
        if (!node || typeof node !== 'object') {
          body.innerHTML = '<div class="cfg-empty">该渠道还没有配置数据。先在主窗口完成绑定，配置会出现在这里。</div>';
          return false;
        }
        body.innerHTML = '';
        const basic = CHANNEL_BASIC[def.id];
        const hide = CHANNEL_NO_SWITCH.includes(def.id) ? ['enabled'] : [];
        renderCfgInto(body, node, 'channels.' + def.id, 0, { basic, hide });
        return true;
      };

      // 打开就强制读文件再画。之前先用缓存抢渲染，缓存陈旧时开关会短暂显示旧值，
      // 用户这时点保存就把旧值写回去了（钉钉曾被这样写成 enabled:false）。
      body.innerHTML = skeletonRows(4);
      (async () => {
        try {
          await Promise.race([
            loadConfigSnapshot(true),
            new Promise((_, rej) => setTimeout(() => rej(new Error('读取配置超时')), 8000)),
          ]);
        } catch (e) { /* 读失败就按缓存兜底 */ }
        if (!document.body.contains(body)) return;   // 浮窗已经关了
        if (!paint()) {
          body.innerHTML = '<div class="cfg-empty">读取配置失败：'
            + (cfgFileError || '本地配置文件不可读')
            + '</div>';
        }
      })();

      return async () => {
        // 点保存就提交当前表单值，不做"是否有改动"的前置判断
        const patch = collectCfgPatch(body, { force: true });
        if (!patch) {
          toast('没有可保存的内容');
          return;
        }
        // 渠道不暴露启用开关：保存即视为启用，填了 ID / Secret 就该连通
        if (CHANNEL_NO_SWITCH.includes(def.id)) {
          patch.channels = patch.channels || {};
          patch.channels[def.id] = patch.channels[def.id] || {};
          patch.channels[def.id].enabled = true;
        }

        // 开关是否被改动：钉钉是长连接，热重载会把旧连接残留下来
        const nodeBefore = (cfgCache.channels || {})[def.id] || {};
        const nodePatch = (patch.channels || {})[def.id] || {};
        const enabledChanged = Object.prototype.hasOwnProperty.call(nodePatch, 'enabled')
          && !!nodePatch.enabled !== !!nodeBefore.enabled;

        // 先把浮窗关掉再提交：config.patch 要走网关，几秒都可能，别让人盯着弹窗等
        $('#scModal')?.classList.remove('show');
        toast('正在保存…');

        // 配置写本机 openclaw.json（客户端侧），走网关的 config.patch
        patchConfig(patch, def.name).then(() => {
          renderChannelCards();
          if (enabledChanged && def.bind === 'ding') {
            // 关掉再开时插件会留下重连定时器，旧 Stream 连接不释放，
            // 钉钉可能把消息投到失效连接上（表现：显示已启用但收不到消息）。
            // 整个网关重启最干净，约 5~10 秒。
            toast('正在重启网关以重新建立连接…');
            ipcRenderer.invoke('restart-gateway').catch(() => {});
            // 网关起来后把渠道状态和配置重新刷一遍
            setTimeout(() => {
              loadChannels().catch(() => {});
              loadConfigSnapshot(true).then(() => renderChannelCards()).catch(() => {});
            }, 9000);
            return;
          }
          toast('配置已保存');
          confirmChannelReload(0);
        }).catch((e) => {
          toast('保存失败：' + (e.message || '未知错误'));
          // 失败时缓存可能还停在乐观值，重画一次回到真实状态
          renderChannelCards();
        });
      };
    });
  }

  /* ---------------- 定时任务 ---------------- */
  /* ---------------- 自定义模型 ---------------- */
  async function loadModelPanel() {
    const box = $('#modelList');
    if (!box) return;
    const cfg = await loadConfigSnapshot().catch(() => ({}));
    const providers = (cfg && cfg.models && cfg.models.providers) || {};
    const rows = [];
    Object.keys(providers).forEach((pid) => {
      ((providers[pid] && providers[pid].models) || []).forEach((m) => {
        if (m && m.id) rows.push({ pid, id: m.id, name: m.name || m.id, base: providers[pid].baseUrl || '' });
      });
    });
    if (!rows.length) {
      box.innerHTML = '<div class="cfg-empty">还没有自定义模型。</div>';
      return;
    }
    box.innerHTML = '';
    rows.forEach((r) => {
      const row = document.createElement('div');
      row.className = 'task-row';
      const main = document.createElement('div');
      main.className = 'task-main';
      const name = document.createElement('div');
      name.className = 'task-name';
      name.textContent = `${r.name} · ${r.pid}`;
      const meta = document.createElement('div');
      meta.className = 'task-meta';
      meta.textContent = r.base;
      main.appendChild(name);
      if (r.base) main.appendChild(meta);
      row.appendChild(main);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'sbtn';
      del.textContent = '移除';
      del.addEventListener('click', async () => {
        if (!window.confirm(`移除模型「${r.name}」？`)) return;
        try {
          // 数组整体替换成过滤后的列表，深合并不会自动删元素
          const next = ((providers[r.pid] && providers[r.pid].models) || []).filter((m) => m && m.id !== r.id);
          await patchConfig({ models: { providers: { [r.pid]: { models: next } } } }, '移除模型');
          toast('已移除');
          loadModelPanel();
        } catch (e) {
          toast('移除失败：' + (e.message || '未知错误'));
        }
      });
      row.appendChild(del);
      box.appendChild(row);
    });
  }

  /** 常用供应商预设，选完自动填好 provider id 和 baseUrl */
  const PROVIDER_PRESETS = [
    { id: 'deepseek', name: 'DeepSeek', base: 'https://api.deepseek.com/v1' },
    { id: 'openai', name: 'OpenAI', base: 'https://api.openai.com/v1' },
    { id: 'moonshot', name: '月之暗面 Kimi', base: 'https://api.moonshot.cn/v1' },
    { id: 'dashscope', name: '阿里云通义千问', base: 'https://dashscope.aliyuncs.com/compatible-mode/v1' },
    { id: 'zhipu', name: '智谱 GLM', base: 'https://open.bigmodel.cn/api/paas/v4' },
    { id: 'tencent', name: '腾讯云 Token Plan', base: 'https://api.hunyuan.cloud.tencent.com/v1' },
    { id: '__custom', name: '自定义', base: '' },
  ];

  function openAddModelModal() {
    showScModal('添加模型', (body) => {
      const opts = PROVIDER_PRESETS
        .map((p) => `<option value="${p.id}">${p.name}</option>`)
        .join('');
      body.innerHTML = `
        <div class="srow"><div class="txt"><div class="lab">供应商</div></div>
          <select class="inp" id="mPreset">${opts}</select>
        </div>
        <div class="srow" id="mIdRow" style="display:none"><div class="txt"><div class="lab">供应商 ID</div></div>
          <input class="inp" id="mPid" placeholder="deepseek">
        </div>
        <div class="srow" id="mBaseRow" style="display:none"><div class="txt"><div class="lab">接口地址</div></div>
          <input class="inp" id="mBase" placeholder="https://api.example.com/v1">
        </div>
        <div class="srow"><div class="txt"><div class="lab">API Key</div></div>
          <input class="inp" id="mKey" type="password" placeholder="sk-...">
        </div>
        <div class="srow"><div class="txt"><div class="lab">模型 ID</div></div>
          <input class="inp" id="mId" placeholder="deepseek-chat">
        </div>
        <div class="srow"><div class="txt"><div class="lab">显示名称</div></div>
          <input class="inp" id="mName" placeholder="可选">
        </div>
      `;
      const preset = body.querySelector('#mPreset');
      const idRow = body.querySelector('#mIdRow');
      const baseRow = body.querySelector('#mBaseRow');
      const syncPreset = () => {
        const custom = preset.value === '__custom';
        idRow.style.display = custom ? 'flex' : 'none';
        baseRow.style.display = custom ? 'flex' : 'none';
      };
      preset.addEventListener('change', syncPreset);
      syncPreset();

      return async () => {
        const pv = preset.value;
        const found = PROVIDER_PRESETS.find((x) => x.id === pv);
        const pid = pv === '__custom' ? ($('#mPid')?.value || '').trim() : pv;
        const base = pv === '__custom' ? ($('#mBase')?.value || '').trim() : (found ? found.base : '');
        const key = ($('#mKey')?.value || '').trim();
        const id = ($('#mId')?.value || '').trim();
        const name = ($('#mName')?.value || '').trim();
        if (!pid || !base || !id) {
          toast('供应商、接口地址、模型 ID 必填');
          return;
        }
        await patchConfig({
          models: {
            providers: {
              [pid]: {
                api: 'openai-completions',
                baseUrl: base,
                apiKey: key,
                models: [{ id, name: name || id }],
              },
            },
          },
        }, '添加自定义模型');
        toast('已添加');
        $('#scModal')?.classList.remove('show');
        loadModelPanel();
      };
    });
  }

  async function loadTaskPanel() {
    const box = $('#taskList');
    if (!box) return;
    box.innerHTML = skeletonRows(3);
    let jobs = [];
    try {
      const r = await gwRetry('cron.list', {}, 2);
      jobs = (r && (r.jobs || r.tasks || r.items)) || [];
    } catch (e) {
      box.innerHTML = '<div class="cfg-empty">读取任务失败：' + (e.message || '网关未响应') + '</div>';
      return;
    }
    if (!Array.isArray(jobs) || !jobs.length) {
      box.innerHTML = '<div class="cfg-empty">还没有定时任务。可在对话里让 AI 员工创建，或用 cron.add 接口写入。</div>';
      return;
    }
    box.innerHTML = '';
    jobs.forEach((job) => {
      const row = document.createElement('div');
      row.className = 'task-row';
      const main = document.createElement('div');
      main.className = 'task-main';
      const name = document.createElement('div');
      name.className = 'task-name';
      name.textContent = job.name || job.id || '未命名任务';
      const meta = document.createElement('div');
      meta.className = 'task-meta';
      const sched = job.schedule || job.cron || job.expression || '';
      meta.textContent = [sched, job.enabled === false ? '已暂停' : '运行中'].filter(Boolean).join(' · ');
      main.appendChild(name);
      main.appendChild(meta);
      row.appendChild(main);

      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'sbtn';
      del.textContent = '删除';
      del.addEventListener('click', async () => {
        if (!window.confirm('删除任务「' + name.textContent + '」？')) return;
        try {
          await gwRetry('cron.remove', { id: job.id, jobId: job.id }, 1);
          toast('已删除');
          loadTaskPanel();
        } catch (e) {
          toast('删除失败：' + (e.message || '未知错误'));
        }
      });
      row.appendChild(del);
      box.appendChild(row);
    });
  }

  /* ---------------- 技能 ---------------- */
  async function loadSkillPanel() {
    const box = $('#skillList');
    if (!box) return;
    box.innerHTML = skeletonRows(3);
    let list = [];
    try {
      const r = await gwRetry('skills.list', {}, 2);
      list = (r && (r.skills || r.entries || r.items)) || [];
    } catch (e) {
      box.innerHTML = '<div class="cfg-empty">读取技能失败：' + (e.message || '网关未响应') + '</div>';
      return;
    }
    if (!Array.isArray(list) || !list.length) {
      box.innerHTML = '<div class="cfg-empty">还没有安装技能。</div>';
      return;
    }
    box.innerHTML = '';
    list.forEach((sk) => {
      const row = document.createElement('div');
      row.className = 'task-row';
      const main = document.createElement('div');
      main.className = 'task-main';
      const name = document.createElement('div');
      name.className = 'task-name';
      name.textContent = sk.name || sk.id || '未命名技能';
      const desc = document.createElement('div');
      desc.className = 'task-meta';
      desc.textContent = sk.description || sk.summary || '';
      main.appendChild(name);
      if (desc.textContent) main.appendChild(desc);
      row.appendChild(main);
      const tag = document.createElement('span');
      tag.className = 'pill' + (sk.enabled === false ? '' : ' ok');
      tag.textContent = sk.enabled === false ? '已停用' : '已启用';
      row.appendChild(tag);
      box.appendChild(row);
    });
  }

  async function loadCfgPage(key, opts) {
    const rootPath = CFG_PAGES[key];
    const root = $('#cfg-' + key);
    if (!rootPath) return;
    // 保存后重渲染走 quiet：缓存刚更新过，不用闪一下骨架
    const quiet = !!(opts && opts.quiet);
    if (root && !quiet) root.innerHTML = skeletonRows(4);
    let cfg = {};
    try {
      cfg = await loadConfigSnapshot();
    } catch (e) {
      if (root) root.innerHTML = '<div class="cfg-empty">读取配置失败：' + (e.message || '网关未响应') + '</div>';
      return;
    }
    if (!root) return;
    const node = key === 'channels' ? cfg.channels
      : key === 'gateway' ? cfg.gateway
      : key === 'automation' ? (cfg.automation || cfg.cron)
      : key === 'worktrees' ? (cfg.worktrees || (cfg.repo && cfg.repo.worktrees))
      : cfg[key];
    root.innerHTML = '';
    if (!node || typeof node !== 'object' || !Object.keys(node).length) {
      root.innerHTML = '<div class="cfg-empty">该分组还没有配置项。原生配置里没有这一段，接上之后会自动出现在这里。</div>';
      return;
    }
    renderCfgInto(root, node, rootPath, 0);

    const bar = document.createElement('div');
    bar.className = 'cfg-actions';
    const save = document.createElement('button');
    save.className = 'sbtn solid';
    save.textContent = '保存修改';
    save.addEventListener('click', async () => {
      const patch = collectCfgPatch(root);
      if (!patch) {
        toast('没有改动');
        return;
      }
      save.disabled = true;
      save.textContent = '保存中…';
      try {
        await patchConfig(patch, '设置中心 · ' + key);
        toast('已保存');
        await loadCfgPage(key, { quiet: true });
      } catch (e) {
        toast('保存失败：' + (e.message || '未知错误'));
        save.disabled = false;
        save.textContent = '保存修改';
      }
    });
    bar.appendChild(save);
    root.appendChild(bar);
  }

  /* ---------------- AI 员工（读原生配置树） ---------------- */
  let cfgSnapshot = null;

  let cfgCache = {};
  let cfgLoadedAt = 0;
  let cfgPending = null;
  let cfgFileError = '';
  const CFG_CACHE_KEY = 'cfgCacheV1';
  const CFG_TTL = 5 * 60 * 1000;

  /** 先用上次的配置文件渲染，再后台刷新：网关只提供全量 config.get，这是唯一能压掉等待的办法 */
  function readCfgDiskCache() {
    if (cfgLoadedAt) return;
    try {
      const saved = store.get(CFG_CACHE_KEY, null);
      // 空对象是坏缓存（之前某次失败写进去的），直接丢掉，否则会一直渲染空表单
      if (saved && saved.at && saved.data && Object.keys(saved.data).length && Date.now() - saved.at < CFG_TTL) {
        cfgCache = saved.data;
        cfgLoadedAt = saved.at;
      } else if (saved) {
        store.set(CFG_CACHE_KEY, null);
      }
    } catch (e) { /* ignore */ }
  }

  /** config.patch 是深合并语义，本地缓存也要按同样方式并入，否则重开浮窗还是旧值 */
  function mergeCfgDeep(target, src) {
    Object.keys(src || {}).forEach((k) => {
      const v = src[k];
      if (v && typeof v === 'object' && !Array.isArray(v)) {
        if (!target[k] || typeof target[k] !== 'object' || Array.isArray(target[k])) target[k] = {};
        mergeCfgDeep(target[k], v);
      } else {
        target[k] = v;
      }
    });
    return target;
  }

  /** 保存成功后立刻把改动并进展示缓存：重开浮窗马上是新值，不用等 60 秒 TTL 过期 */
  function commitCfgCache(obj) {
    if (!cfgCache || typeof cfgCache !== 'object') cfgCache = {};
    mergeCfgDeep(cfgCache, obj || {});
    cfgLoadedAt = Date.now();
    try { store.set(CFG_CACHE_KEY, { at: cfgLoadedAt, data: cfgCache }); } catch (e) { /* ignore */ }
  }

  /** 走网关拿配置：慢（实测 3~10 秒），但只有它能给出 baseHash */
  let cfgRpcPending = null;

  async function loadConfigRpc() {
    // config.get 要 4~10 秒，并发调用合并成一次，别互相排队
    if (cfgRpcPending) return cfgRpcPending;
    cfgRpcPending = (async () => {
      const r = await gwRetry('config.get', {}, 2);
      cfgSnapshot = r || null;
      cfgLoadedAt = Date.now();
      // 只为拿 baseHash；界面展示统一用本地文件，避免两边内容不一致时来回跳
      let parsed = null;
      if (r && typeof r.raw === 'string') {
        try { parsed = JSON.parse(r.raw); } catch (e) { parsed = null; }
      } else if (r && (r.config || r)) {
        parsed = r.config || r;
      }
      if (parsed && !Object.keys(cfgCache).length) cfgCache = parsed;
      return cfgCache;
    })().finally(() => { cfgRpcPending = null; });
    return cfgRpcPending;
  }

  /** 展示用：优先读本地文件，毫秒级 */
  async function loadConfigSnapshot(force) {
    readCfgDiskCache();
    if (!force && cfgLoadedAt && Date.now() - cfgLoadedAt < 60000) return cfgCache;
    try {
      const r = await ipcRenderer.invoke('read-openclaw-config');
      if (r && r.ok && r.data && Object.keys(r.data).length) {
        cfgCache = r.data;
        cfgLoadedAt = Date.now();
        cfgFileError = '';
        try { store.set(CFG_CACHE_KEY, { at: cfgLoadedAt, data: cfgCache }); } catch (e) { /* ignore */ }
        return cfgCache;
      }
      if (r && r.ok) {
        cfgFileError = '配置文件内容为空';
      } else {
        cfgFileError = (r && r.error) || '通道返回空';
      }
    } catch (e) {
      cfgFileError = e.message || '通道不可用';
    }
    if (cfgPending) return cfgPending;
    cfgPending = loadConfigRpc().then((data) => {
      try { store.set(CFG_CACHE_KEY, { at: Date.now(), data }); } catch (e) { /* ignore */ }
      return data;
    }).finally(() => { cfgPending = null; });
    return cfgPending;
  }

  async function patchConfig(obj, note) {
    const raw = JSON.stringify(obj);

    const submit = async () => {
      // 文件读取不带 hash，保存前必须走一次网关拿版本号
      if (!cfgSnapshot || !cfgSnapshot.hash) {
        await loadConfigRpc();
      }
      const baseHash = cfgSnapshot && cfgSnapshot.hash;
      if (!baseHash) throw new Error('缺少配置版本号，请重开设置窗口');

      const res = await gwRetry('config.patch', {
        baseHash,
        raw,
        note: note || 'CoWorker 设置',
      }, 1);

      // 网关返回新 hash 就复用，省掉一次 4~10 秒的 config.get。
      // 注意它多数时候只回 {ok, path, config}，没有 hash —— 但 patch 已经落地了，
      // 缓存必须无条件并入，否则界面要等下一轮读文件才变（保存后卡片半天不亮）。
      const nextHash = res && (res.hash || (res.config && res.config.hash) || (res.payload && res.payload.hash));
      cfgSnapshot = nextHash ? { hash: nextHash } : null;
      commitCfgCache(obj);
      if (!nextHash) loadConfigRpc().catch(() => {});
      return res;
    };

    try {
      return await submit();
    } catch (e) {
      const msg = (e && e.message) || '';

      // 乐观锁：配置在别处改过（平台下发 / 上次保存 / 网关重启），重拉版本号再提交一次
      if (/config changed since last load|base hash|re-run config\.get/i.test(msg)) {
        cfgSnapshot = null;
        cfgLoadedAt = 0;
        await loadConfigRpc();
        return submit();
      }

      if (/超时|timeout/i.test(msg)) {
        throw new Error('网关响应较慢，请稍后重试');
      }
      throw e;
    }
  }

  async function loadAgentPanel() {
    const cfg = await loadConfigSnapshot();
    const agents = (cfg && cfg.agents) || {};
    const defs = agents.defaults || {};
    const models = (cfg && cfg.models) || {};
    const providers = models.providers || {};

    // 模型下拉：只列荐智绑定的模型，自定义模型走设置里的「模型」页
    const sel = $('#setAgentModel');
    if (sel) {
      const opts = [];
      const zp = providers['jianzhi-proxy'];
      ((zp && zp.models) || []).forEach((m) => {
        if (m && m.id) opts.push({ value: `jianzhi-proxy/${m.id}`, label: m.name || m.id });
      });
      // 用户在模型页加的 provider 也带进来，但排在荐智之后
      Object.keys(providers).forEach((pid) => {
        if (pid === 'jianzhi-proxy') return;
        ((providers[pid] && providers[pid].models) || []).forEach((m) => {
          if (m && m.id) opts.push({ value: `${pid}/${m.id}`, label: `${m.name || m.id}（自定义）` });
        });
      });
      const cur = defs.model || '';
      if (cur && !opts.some((o) => o.value === cur)) opts.unshift({ value: cur, label: cur });
      sel.innerHTML = opts.map((o) => `<option value="${o.value}">${o.label}</option>`).join('')
        + '<option value="__custom">配置自定义模型…</option>';
      sel.value = cur;
      sel.onchange = () => {
        if (sel.value === '__custom') {
          sel.value = cur;
          selectPanel('models');
        }
      };
    }

    const ws = $('#setAgentWorkspace');
    if (ws && document.activeElement !== ws) ws.value = defs.workspace || '';
    const cc = $('#setAgentConcurrent');
    if (cc && document.activeElement !== cc) cc.value = defs.maxConcurrent || 1;

    const pid = Object.keys(providers)[0] || '';
    text('setAgentProvider', pid ? `${pid} · ${providers[pid].baseUrl || ''}` : '未配置');

    const mem = defs.memorySearch;
    text('setAgentMemory2', mem && mem.provider
      ? `已启用 · ${mem.provider}${mem.model ? ' / ' + mem.model : ''}`
      : '未启用');
  }

  function bindAgentPanel() {
    $('#saveAgentModel')?.addEventListener('click', async () => {
      const v = $('#setAgentModel')?.value || '';
      if (!v) return;
      try {
        await patchConfig({ agents: { defaults: { model: v } } }, '修改主模型');
        toast('已保存');
      } catch (e) { toast('保存失败：' + (e.message || '未知错误')); }
    });

    $('#saveAgentWorkspace')?.addEventListener('click', async () => {
      const v = ($('#setAgentWorkspace')?.value || '').trim();
      if (!v) return;
      try {
        await patchConfig({ agents: { defaults: { workspace: v } } }, '修改工作目录');
        toast('已保存，重启网关后生效');
      } catch (e) { toast('保存失败：' + (e.message || '未知错误')); }
    });

    $('#saveAgentConcurrent')?.addEventListener('click', async () => {
      const n = Number($('#setAgentConcurrent')?.value || 0);
      if (!n || n < 1) return;
      try {
        await patchConfig({ agents: { defaults: { maxConcurrent: n } } }, '修改并发上限');
        toast('已保存');
      } catch (e) { toast('保存失败：' + (e.message || '未知错误')); }
    });
  }

  /** 开关状态唯一写入口：视觉与无障碍语义一起改 */
  function setSwitchState(el, on) {
    if (!el) return;
    el.classList.toggle('on', !!on);
    if (!el.hasAttribute('role')) el.setAttribute('role', 'switch');
    el.setAttribute('aria-checked', on ? 'true' : 'false');
  }

  /* ---------------- 偏好 ---------------- */
  function renderPrefs() {
    $$('[data-pref]').forEach((el) => {
      const key = el.dataset.pref;
      const on = key === 'sideOpenOnLaunch'
        ? store.get('sideOpenOnLaunch', true) !== false
        : !!prefs[key];
      setSwitchState(el, on);
    });
    const proxy = $('#setProxy');
    if (proxy && document.activeElement !== proxy) proxy.value = prefs.proxyUrl || '';
    $$('#segFont button').forEach((b) => {
      b.classList.toggle('on', Number(b.dataset.font) === Number(store.get('font', 3)));
    });
    $$('#segTheme button').forEach((b) => b.classList.toggle('on', b.dataset.theme === themeMode));
  }

  async function loadPrefs() {
    try {
      prefs = (await ipcRenderer.invoke('app-prefs-get')) || {};
    } catch (e) {
      prefs = {};
    }
    renderPrefs();
  }

  async function setPref(key, value) {
    try {
      const r = await ipcRenderer.invoke('app-prefs-set', { [key]: value });
      if (r && r.prefs) prefs = r.prefs;
      if (key === 'sideOpenOnLaunch') store.set('sideOpenOnLaunch', value);
      ipcRenderer.invoke('settings-changed', { kind: 'prefs' }).catch(() => {});
    } catch (e) {
      toast('保存失败');
    }
  }

  /* ---------------- 渠道 ---------------- */
  function applyChannelPill(el, bound) {
    if (!el) return;
    el.style.display = bound ? '' : 'none';
    if (bound) {
      el.className = 'pill ok';
      el.textContent = '已绑定';
    }
  }

  async function loadChannels() {
    try {
      const r = await gwRetry('channels.status', {}, 2);
      const list = (r && r.channels) || {};
      channelState = {
        wechat: !!(list['openclaw-weixin'] && list['openclaw-weixin'].configured),
        ding: !!(list['dingtalk-connector'] && list['dingtalk-connector'].configured)
      };
    } catch (e) {
      channelState = { wechat: null, ding: null };
    }

    const w = channelState.wechat;
    const d = channelState.ding;
    text('setWechatHint', w === null ? '读取中…' : w ? '已绑定，可在微信里下发指令' : '未绑定，扫码后可使用微信助理');
    text('setDingHint', d === null ? '读取中…' : d ? '已绑定，群聊可直接 @AI 员工' : '未绑定，配置机器人后使用');
    applyChannelPill($('#setWechatPill'), w === true);
    applyChannelPill($('#setDingPill'), d === true);
    renderChannelCards();
    const wb = $('#setWechatBtn');
    if (wb) wb.textContent = w ? '管理' : '绑定';
    const db = $('#setDingBtn');
    if (db) db.textContent = d ? '管理' : '绑定';
  }

  /* ---------------- AI 员工 / 网关 ---------------- */
  async function loadAgent() {
    let cfg = null;
    try {
      const r = await gwRetry('config.get', {}, 2);
      cfg = JSON.parse((r && r.raw) || '{}');
    } catch (e) {
      cfg = null;
    }

    if (cfg) {
      const defaults = (cfg.agents && cfg.agents.defaults) || {};
      setVal('setWorkDir', defaults.workspace);
      const model = defaults.model;
      setVal('setAgentModel', typeof model === 'string' ? model : (model && model.primary));
      const mcp = Object.keys((cfg.mcp && cfg.mcp.servers) || {}).length;
      setVal('setMcp', mcp ? mcp + ' 个服务' : '', '未配置');
    }

    try {
      const ag = await gwRetry('agents.list', {}, 1);
      const first = ag && ag.agents && ag.agents[0];
      if (first) {
        const model = first.model;
        const primary = typeof model === 'string' ? model : (model && model.primary);
        if (primary) setVal('setAgentModel', primary);
      }
    } catch (e) {
      /* 网关未就绪 */
    }

    const fallbackName = (prefs.coworkerName || '').trim();
    if (fallbackName) {
      text('setAccName', fallbackName);
    }
  }

  async function loadGateway() {
    try {
      const st = await gwRetry('status', {}, 2);
      const url = (st && (st.gatewayUrl || st.url)) || '127.0.0.1:18789';
      setVal('setGatewayUrl', url);
      setVal('setAboutUrl', url);
      const ok = !!(st && (st.ok || st.ready || st.status === 'running'));
      const pill = $('#setGatewayPill');
      if (pill) {
        pill.className = 'pill' + (ok ? ' ok' : '');
        pill.textContent = ok ? '运行中' : '未就绪';
      }
    } catch (e) {
      setVal('setGatewayUrl', '', '未连接');
      const pill = $('#setGatewayPill');
      if (pill) {
        pill.className = 'pill';
        pill.textContent = '未连接';
      }
    }

    try {
      const ver = await ipcRenderer.invoke('runtime-version');
      setVal('setAboutVer', ver && ver.ok && ver.version ? 'v' + ver.version : '');
    } catch (e) {
      setVal('setAboutVer', '');
    }
  }

  /* ---------------- 关于 / 检查更新 ---------------- */
  async function loadAbout() {
    try {
      const r = await ipcRenderer.invoke('app-version');
      setVal('setAppVer', r && r.ok && r.version ? 'v' + r.version : '');
    } catch (e) { /* 旧版主进程没有这个通道 */ }

    // 运行时版本是内置 openclaw 的版本，和客户端版本是两个东西
    try {
      const rv = await ipcRenderer.invoke('runtime-version');
      setVal('setAboutVer', rv && rv.ok && rv.version ? 'v' + rv.version : '—');
    } catch (e) {
      setVal('setAboutVer', '—');
    }
  }

  /**
   * 检查更新：第一次点查版本，有新版按钮变成「下载 vX」，再点才开始下载。
   * 不在检查阶段自动下载，避免用户只是想看一眼版本。
   */
  function bindAboutPanel() {
    loadAbout();
    const btn = $('#setCheckUpdate');
    if (!btn) return;
    let pending = null;

    btn.addEventListener('click', async () => {
      if (btn.disabled) return;

      if (pending) {
        btn.disabled = true;
        btn.textContent = '下载中…';
        const onProgress = (_e, p) => {
          if (p && typeof p.percent === 'number') btn.textContent = `下载 ${p.percent}%`;
        };
        ipcRenderer.on('app-update-progress', onProgress);
        let r = null;
        try {
          r = await ipcRenderer.invoke('download-app-update');
        } catch (e) {
          r = { ok: false, error: e.message };
        } finally {
          ipcRenderer.removeListener('app-update-progress', onProgress);
          btn.disabled = false;
        }
        if (r && r.ok) {
          pending = null;
          btn.textContent = '检查更新';
          toast(r.openError ? '安装包已下载，请手动运行：' + r.path : '安装程序已启动，按向导完成更新');
        } else {
          btn.textContent = '重新下载 v' + pending.latest;
          toast('下载失败：' + ((r && r.error) || '未知错误'));
        }
        return;
      }

      btn.disabled = true;
      btn.textContent = '检查中…';
      let r = null;
      try {
        r = await ipcRenderer.invoke('check-app-update');
      } catch (e) {
        r = { ok: false, error: e.message };
      }
      btn.disabled = false;
      if (!r || !r.ok) {
        btn.textContent = '检查更新';
        toast('检查更新失败：' + ((r && r.error) || '未知错误'));
        return;
      }
      if (r.current) setVal('setAppVer', 'v' + r.current);
      if (!r.available) {
        btn.textContent = '检查更新';
        toast('已是最新版本（v' + r.current + '）');
        return;
      }
      pending = r;
      btn.textContent = '下载 v' + r.latest;
      toast('发现新版本 v' + r.latest);
    });
  }

  /* ---------------- 菜单 ---------------- */
  function menuVisible() {
    const saved = store.get('menuVisible', null);
    return saved && typeof saved === 'object' ? saved : {};
  }

  function menuOrdered() {
    const saved = store.get('menuOrder', null);
    if (!Array.isArray(saved) || !saved.length) return MENU_ITEMS.slice();
    const map = new Map(MENU_ITEMS.map((m) => [m.key, m]));
    const out = [];
    saved.forEach((key) => {
      if (map.has(key)) {
        out.push(map.get(key));
        map.delete(key);
      }
    });
    map.forEach((m) => out.push(m));
    return out;
  }

  function renderMenu() {
    const host = $('#setMenuList');
    if (!host) return;
    const vis = menuVisible();
    const items = menuOrdered();
    host.innerHTML = items.map((m, i) => `
      <div class="srow" data-key="${m.key}">
        <div class="txt"><div class="lab">${m.name}</div></div>
        <div class="ord">
          <button data-move="-1" ${i === 0 ? 'disabled' : ''} title="上移" aria-label="上移 ${m.name}">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 19V5M6 11l6-6 6 6"/></svg>
          </button>
          <button data-move="1" ${i === items.length - 1 ? 'disabled' : ''} title="下移" aria-label="下移 ${m.name}">
            <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M6 13l6 6 6-6"/></svg>
          </button>
        </div>
        <button class="switch${vis[m.key] === false ? '' : ' on'}" data-menu-visible="${m.key}"
          role="switch" aria-checked="${vis[m.key] === false ? 'false' : 'true'}"
          aria-label="${m.name}" ${m.fixed ? 'disabled title="主入口不可隐藏"' : ''}></button>
      </div>`).join('');
  }

  /* ---------------- 账号 ---------------- */
  async function renderAccount() {
    let st = {};
    try { st = (await ipcRenderer.invoke('get-init-state')) || {}; } catch (e) { /* ignore */ }
    const activated = st.needEnroll === false || st.activated === true;

    let profile = {};
    try {
      const r = await ipcRenderer.invoke('fetch-user-profile');
      if (r && r.ok && r.data) profile = r.data;
    } catch (e) { /* 平台不可达时退回本地 */ }

    const username = String(profile.username || '').trim();   // 中文显示名
    const account = String(profile.name || '').trim();        // 账号名，如 yzzd_robot

    text('setAuthHint', st.serverReachable === false ? '平台暂不可达' : '已与平台通信');
    const pill = $('#setAuthPill');
    if (pill) {
      pill.className = 'pill' + (activated ? ' ok' : '');
      pill.textContent = activated ? '已授权' : '未授权';
    }

    const dn = $('#setDisplayName');
    if (dn && document.activeElement !== dn) {
      dn.value = (store.get('displayName', '') || '').trim() || username;
    }
    // 账号页「员工」指绑定的 AI 员工账号名，不是显示名
    text('setAccName', account || username || '—');
    text('setAgentName', account || username || '—');
  }
  /* ---------------- 事件 ---------------- */
  function bind() {
    $('#scClose')?.addEventListener('click', () => window.close());

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') window.close();
    });

    $('#scNav')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-panel]');
      if (b) selectPanel(b.dataset.panel);
    });

    // 搜索
    $('#scSearch')?.addEventListener('input', (e) => {
      const q = (e.target.value || '').trim().toLowerCase();
      $$('#scNav .n').forEach((b) => {
        b.style.display = !q || b.textContent.toLowerCase().indexOf(q) !== -1 ? '' : 'none';
      });
      $$('#scNav .sgh').forEach((g) => {
        let el = g.nextElementSibling;
        let any = false;
        while (el && !el.classList.contains('sgh')) {
          if (el.classList.contains('n') && el.style.display !== 'none') any = true;
          el = el.nextElementSibling;
        }
        g.style.display = any ? '' : 'none';
      });
      const empty = $('#scEmpty');
      if (empty) {
        const visible = $$('#scNav .n').filter((b) => b.style.display !== 'none').length;
        empty.hidden = visible > 0;
      }
    });

    // 偏好开关 / 菜单显隐 / 排序
    document.addEventListener('click', (e) => {
      const sw = e.target.closest('[data-pref]');
      if (sw) {
        const key = sw.dataset.pref;
        const on = !sw.classList.contains('on');
        setSwitchState(sw, on);
        setPref(key, on);
        return;
      }

      const mv = e.target.closest('[data-menu-visible]');
      if (mv && !mv.disabled) {
        const key = mv.dataset.menuVisible;
        const vis = menuVisible();
        const on = !mv.classList.contains('on');
        setSwitchState(mv, on);
        vis[key] = on;
        store.set('menuVisible', vis);
        ipcRenderer.invoke('settings-changed', { kind: 'menu' }).catch(() => {});
        return;
      }

      const move = e.target.closest('[data-move]');
      if (move && !move.disabled) {
        const row = move.closest('[data-key]');
        const key = row && row.dataset.key;
        if (!key) return;
        const keys = menuOrdered().map((m) => m.key);
        const from = keys.indexOf(key);
        const to = from + Number(move.dataset.move);
        if (from < 0 || to < 0 || to >= keys.length) return;
        keys.splice(to, 0, keys.splice(from, 1)[0]);
        store.set('menuOrder', keys);
        renderMenu();
        ipcRenderer.invoke('settings-changed', { kind: 'menu' }).catch(() => {});
        return;
      }

      const todo = e.target.closest('[data-todo]');
      if (todo) toast(todo.dataset.todo + '：即将提供');
    });

    // 主题 / 字号
    $('#segTheme')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-theme]');
      if (b) applyTheme(b.dataset.theme, true);
    });

    $('#segFont')?.addEventListener('click', (e) => {
      const b = e.target.closest('[data-font]');
      if (!b) return;
      const size = Number(b.dataset.font);
      store.set('font', size);
      $$('#segFont button').forEach((x) => x.classList.toggle('on', x === b));
      // 设置窗口自己也要跟着变，否则在这里调字号看不到任何变化
      applyFontZoom(size);
      ipcRenderer.invoke('settings-changed', { kind: 'font', size }).catch(() => {});
    });

    // 代理
    $('#saveProxy')?.addEventListener('click', async () => {
      const url = (($('#setProxy') && $('#setProxy').value) || '').trim();
      const patch = url
        ? { proxyUrl: url, proxyMode: 'custom' }
        : { proxyUrl: '', proxyMode: 'direct' };
      try {
        const r = await ipcRenderer.invoke('app-prefs-set', patch);
        if (r && r.prefs) prefs = r.prefs;
        ipcRenderer.invoke('settings-changed', { kind: 'prefs' }).catch(() => {});
        toast(url ? '代理已保存' : '已恢复直连');
      } catch (e) {
        toast('保存失败');
      }
    });

    // 渠道绑定
    $('#setWechatBtn')?.addEventListener('click', () => {
      ipcRenderer.invoke('settings-open-channel', { channel: 'wechat' }).catch(() => {});
    });
    $('#setDingBtn')?.addEventListener('click', () => {
      ipcRenderer.invoke('settings-open-channel', { channel: 'dingtalk' }).catch(() => {});
    });

    // 工作目录
    $('#setWorkDirBtn')?.addEventListener('click', async () => {
      try {
        const picked = await ipcRenderer.invoke('select-workdir');
        if (!picked || !picked.success) {
          if (picked && picked.error && picked.error !== '用户取消选择') toast(picked.error);
          return;
        }
        const dir = picked.path || '';
        if (!dir) return;
        const saved = await ipcRenderer.invoke('set-workspace', { dir });
        if (saved && saved.ok) {
          text('setWorkDir', dir);
          toast('工作目录已更新，重启网关后生效');
        } else {
          toast('更新失败：' + ((saved && saved.error) || '未知错误'));
        }
      } catch (e) {
        toast('选择目录失败');
      }
    });

    $('#setRestartGw')?.addEventListener('click', async () => {
      try {
        await ipcRenderer.invoke('restart-gateway');
        toast('网关正在重启');
      } catch (e) {
        toast('重启失败');
      }
    });

    // 日志：在主窗口打开面板
    const openLog = () => {
      ipcRenderer.invoke('settings-changed', { kind: 'open-log' }).catch(() => {});
      window.close();
    };
    $('#setOpenLog')?.addEventListener('click', openLog);
    $('#setExportLog')?.addEventListener('click', openLog);

    $('#setLogout')?.addEventListener('click', () => toast('请通过平台解除绑定'));

    $('#agentOpenConsole')?.addEventListener('click', () => {
      ipcRenderer.invoke('settings-changed', { kind: 'open-console' }).catch(() => {});
      window.close();
    });
  }

  /* ---------------- 启动 ---------------- */
  async function boot() {
    applyTheme(themeMode, false);
    bind();

    const hash = (location.hash || '').replace('#', '');
    selectPanel(PANEL_TITLES[hash] ? hash : 'general');

    await loadPrefs();
    applyFontZoom(store.get('font', 3));
    renderMenu();
    renderAccount().catch(() => {});

    // 先起一个后台请求把配置读进缓存，用户点「配置」时就不用等 RPC
    loadConfigSnapshot().then(() => renderChannelCards()).catch(() => {});
    // 同时备好 config 版本号：没有它保存要现等 4~10 秒
    loadConfigRpc().catch(() => {});
    loadChannels();
    loadCfgPage('channels').catch(() => {});
    loadCfgPage('gateway').catch(() => {});
    bindAgentPanel();
    $('#addModelBtn')?.addEventListener('click', openAddModelModal);
    $('#saveDisplayName')?.addEventListener('click', () => {
      const v = ($('#setDisplayName')?.value || '').trim();
      store.set('displayName', v);
      ipcRenderer.invoke('settings-changed', { kind: 'prefs' }).catch(() => {});
      toast('已保存');
      renderAccount().catch(() => {});
    });
    loadAgentPanel().catch(() => {});
    loadGateway();
    bindAboutPanel();
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 主进程切面板（已打开窗口时重复点设置入口）
  try {
    ipcRenderer.on('settings-select-panel', (_e, panel) => {
      if (panel && PANEL_TITLES[panel]) selectPanel(panel);
    });
  } catch (e) {
    /* 旧版主进程没有该事件 */
  }

  // 网关起来较慢时补一次
  setTimeout(() => {
    loadChannels();
    loadGateway();
  }, 2500);
})();
