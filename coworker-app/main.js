/**
 * 见智 CoWorker - Electron 主进程
 * 路线3: Windows 原生应用
 *
 * 功能:
 * - 生命周期管理
 * - 托盘图标
 * - 拉起/守护 gateway 子进程
 * - 激活流程 (token / jzai:// 深链)
 */

const { app, BrowserWindow, Tray, Menu, ipcMain, protocol, shell, session, nativeTheme, powerSaveBlocker } = require('electron');
const path = require('path');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');

// 标题栏覆盖层配色，必须和 renderer/styles/tokens.css 的 --card 保持一致
const THEME_COLORS = {
  light: { bar: '#F4F4EF', symbol: '#3A3D45' },
  dark: { bar: '#1F1F1D', symbol: '#D8D8D2' }
};

/* ==================== 网关 RPC（主进程侧） ====================
   renderer 直接连 ws 会被网关按 Origin 拒绝（Control UI 的 allowedOrigins 只放行
   网关自身的 host）。主进程用 openclaw 自带的 ws 建连，不带 Origin，鉴权走
   gateway token + client.mode='cli'（只有 cli 模式能拿到 operator 权限）。
================================================================ */
const WSModule = (() => {
  const candidates = [
    path.join(process.resourcesPath || '', 'openclaw', 'node_modules', 'ws'),
    path.join(__dirname, '..', 'openclaw', 'node_modules', 'ws'),
    path.join(__dirname, 'node_modules', 'ws'),
  ];
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch (error) {
      /* 试下一个路径 */
    }
  }
  console.warn('[Gateway RPC] 未找到 ws 模块，页面数据将不可用');
  return null;
})();

const GW_SCOPES = ['operator.admin', 'operator.approvals', 'operator.pairing', 'operator.read', 'operator.write'];

/**
 * 微信登录事件广播到所有窗口：主窗口和独立设置窗口都要能收二维码。
 */
function broadcastToWindows(channel, payload) {
  const { BrowserWindow } = require('electron');
  BrowserWindow.getAllWindows().forEach((win) => {
    try {
      if (win && !win.isDestroyed() && win.webContents) win.webContents.send(channel, payload);
    } catch (err) { /* 单个窗口失败不影响其它 */ }
  });
}

function gatewayRpc(method, params, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    if (!WSModule) {
      reject(new Error('主进程缺少 ws 模块'));
      return;
    }
    if (!currentGatewayToken) {
      reject(new Error('网关尚未就绪'));
      return;
    }

    let settled = false;
    let ws = null;
    const finish = (ok, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { ws.close(); } catch (error) { /* ignore */ }
      if (ok) resolve(value);
      else reject(value);
    };

    try {
      ws = new WSModule(`ws://127.0.0.1:${GATEWAY_PORT}/`);
    } catch (error) {
      reject(new Error('无法连接网关'));
      return;
    }

    const timer = setTimeout(() => finish(false, new Error('网关响应超时')), timeoutMs);

    ws.on('message', (raw) => {
      let msg = null;
      try { msg = JSON.parse(raw.toString()); } catch (error) { return; }
      if (!msg) return;

      if (msg.type === 'event' && msg.event === 'connect.challenge') {
        ws.send(JSON.stringify({
          type: 'req',
          id: 'c1',
          method: 'connect',
          params: {
            minProtocol: 4,
            maxProtocol: 4,
            client: { id: 'cli', version: '1.0.0', platform: 'win32', mode: 'cli' },
            role: 'operator',
            scopes: GW_SCOPES,
            caps: [],
            commands: [],
            permissions: {},
            auth: { token: currentGatewayToken },
            locale: 'zh-CN',
            userAgent: 'jzai-coworker/1.0.0'
          }
        }));
        return;
      }

      if (msg.type !== 'res') return;

      if (msg.id === 'c1') {
        if (!msg.ok) {
          const error = new Error((msg.error && msg.error.message) || '网关鉴权失败');
          error.retryable = !!(msg.error && msg.error.retryable);
          finish(false, error);
          return;
        }
        ws.send(JSON.stringify({ type: 'req', id: 'r1', method, params: params || {} }));
        return;
      }

      if (msg.id === 'r1') {
        if (msg.error) {
          const error = new Error(msg.error.message || '网关返回错误');
          error.retryable = !!msg.error.retryable;
          error.code = msg.error.code;
          finish(false, error);
        } else {
          finish(true, msg.payload);
        }
      }
    });

    ws.on('error', () => finish(false, new Error('无法连接网关')));
    ws.on('close', () => finish(false, new Error('网关连接已关闭')));
  });
}

// 直接读本地配置文件：网关的 config.get 要 3~10 秒（要合并所有插件默认值），
// 读文件是毫秒级，设置窗口展示配置走这条，写仍然走 config.patch 保证校验和热加载
console.log('[Config] read-openclaw-config handler 已注册');
ipcMain.handle('read-openclaw-config', async () => {
  try {
    const file = path.join(app.getPath('home'), '.openclaw', 'openclaw.json');
    const raw = await fs.promises.readFile(file, 'utf8');
    return { ok: true, data: JSON.parse(raw) };
  } catch (error) {
    console.warn('[Config] 读取本地配置失败:', error.message);
    return { ok: false, error: error.message };
  }
});

// 会话标题：sessions.json 里通常没有名字，取 transcript 的第一条用户消息
function firstUserText(head) {
  for (const line of head.split('\n')) {
    if (!line.includes('"user"')) continue;
    try {
      const obj = JSON.parse(line);
      const msg = obj.message || obj;
      if (!msg || msg.role !== 'user') continue;
      const c = msg.content;
      if (typeof c === 'string') return c;
      if (Array.isArray(c)) {
        const t = c.find((x) => x && x.type === 'text' && x.text);
        if (t) return t.text;
      }
    } catch (e) { /* 忽略坏行 */ }
  }
  return '';
}

// 平台用户资料：登录人的显示名在这里（username 是中文名，name 是账号名）
ipcMain.handle('fetch-user-profile', async () => {
  const axios = require('axios');
  const pt = readPersistentToken();
  if (!pt || !pt.token || !pt.mainUrl) return { ok: false, error: '未激活' };
  try {
    const res = await axios.get(`${pt.mainUrl}/api/cw/user/profile`, {
      headers: { Authorization: `Bearer ${pt.token}` },
      timeout: 8000,
    });
    console.log('[Profile] 拿到用户资料:', res.data && (res.data.username || res.data.name));
    return { ok: true, data: res.data || {} };
  } catch (error) {
    console.warn('[Profile] 拉取用户资料失败:', error.message);
    return { ok: false, error: error.message };
  }
});

/** 语义化版本比较：a > b 返回 1，相等 0，小于 -1 */
function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('.').map((x) => parseInt(x, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const x = pa[i] || 0;
    const y = pb[i] || 0;
    if (x > y) return 1;
    if (x < y) return -1;
  }
  return 0;
}

// 客户端自身版本（用户菜单里显示的那个）
ipcMain.handle('app-version', async () => ({
  ok: true,
  version: app.getVersion(),
  name: app.getName(),
}));

// 检查客户端更新：问平台有没有更新的安装包（API Key 鉴权）
ipcMain.handle('check-app-update', async () => {
  const axios = require('axios');
  const current = app.getVersion();
  const pt = readPersistentToken();
  if (!pt || !pt.token || !pt.mainUrl) {
    return { ok: false, current, error: '未激活，无法检查更新' };
  }
  try {
    const res = await axios.get(`${pt.mainUrl}/api/cw/app/version`, {
      headers: { Authorization: `Bearer ${pt.token}` },
      timeout: 8000,
    });
    const data = res.data || {};
    const latest = data.version || '';
    const available = !!(data.available && latest && compareVersions(latest, current) > 0);
    console.log('[Update] 客户端版本:', current, '平台版本:', latest || '(未上传)', '可更新:', available);
    return {
      ok: true,
      current,
      latest: latest || null,
      size: Number(data.size) || 0,
      available,
      downloadUrl: available ? `${pt.mainUrl}/api/cw/app/download` : '',
    };
  } catch (error) {
    console.warn('[Update] 检查更新失败:', error.message);
    return { ok: false, current, error: error.message };
  }
});

// 下载安装包并启动安装向导
ipcMain.handle('download-app-update', async (event) => {
  const axios = require('axios');
  const pt = readPersistentToken();
  if (!pt || !pt.token || !pt.mainUrl) return { ok: false, error: '未激活' };
  const dir = path.join(app.getPath('temp'), 'jzai-coworker-update');
  try {
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, `JZAI-CoWorker-Setup-${Date.now()}.exe`);
    const res = await axios.get(`${pt.mainUrl}/api/cw/app/download`, {
      headers: { Authorization: `Bearer ${pt.token}` },
      responseType: 'stream',
      timeout: 0,
    });
    const total = Number(res.headers['content-length'] || 0);
    let received = 0;
    await new Promise((resolve, reject) => {
      const ws = fs.createWriteStream(target);
      res.data.on('data', (chunk) => {
        received += chunk.length;
        if (total) {
          const percent = Math.min(100, Math.round((received / total) * 100));
          try { event.sender.send('app-update-progress', { received, total, percent }); } catch (e) { /* 窗口已关 */ }
        }
      });
      res.data.on('error', reject);
      ws.on('error', reject);
      ws.on('finish', resolve);
      res.data.pipe(ws);
    });
    console.log('[Update] 安装包已下载:', target, (received / 1024 / 1024).toFixed(1) + 'MB');
    // 启动安装向导：失败时把错误交给渲染层，让用户能手动打开目录
    const openError = await shell.openPath(target);
    return { ok: true, path: target, size: received, openError: openError || '' };
  } catch (error) {
    console.warn('[Update] 下载安装包失败:', error.message);
    return { ok: false, error: error.message };
  }
});

ipcMain.handle('read-session-titles', async () => {
  const out = {};
  try {
    const base = path.join(app.getPath('home'), '.openclaw', 'agents', 'main', 'sessions');
    const idx = JSON.parse(await fs.promises.readFile(path.join(base, 'sessions.json'), 'utf8'));
    await Promise.all(Object.keys(idx).map(async (key) => {
      const meta = idx[key] || {};
      if (meta.displayName) {
        out[key] = String(meta.displayName).trim();
        return;
      }
      const file = meta.sessionFile;
      if (!file) return;
      try {
        const fh = await fs.promises.open(file, 'r');
        const buf = Buffer.alloc(16384);
        const { bytesRead } = await fh.read(buf, 0, 16384, 0);
        await fh.close();
        const text = firstUserText(buf.slice(0, bytesRead).toString('utf8'));
        if (text) out[key] = text.replace(/\s+/g, ' ').trim().slice(0, 32);
      } catch (e) { /* 单个会话失败不影响整体 */ }
    }));
    return { ok: true, titles: out };
  } catch (error) {
    return { ok: false, error: error.message, titles: {} };
  }
});

ipcMain.handle('gw-rpc', async (_event, request) => {
  const method = request && request.method;
  if (!method) return { ok: false, error: 'missing method' };
  try {
    // config.get 要合并全部插件配置，实测 4~11 秒，默认 15 秒容易卡边超时
    const timeout = method === 'config.get' ? 45000 : 15000;
    const payload = await gatewayRpc(method, request.params || {}, timeout);
    return { ok: true, payload };
  } catch (error) {
    return { ok: false, error: error.message, retryable: !!error.retryable, code: error.code };
  }
});

/* ==================== 客户端偏好（托盘/自启/防休眠/代理） ==================== */
let sleepBlockerId = null;
let sleepBlockerType = null;
const prefPath = () => path.join(app.getPath('userData'), 'shell-prefs.json');

function readPrefs() {
  try {
    return JSON.parse(fs.readFileSync(prefPath(), 'utf8'));
  } catch (error) {
    return {};
  }
}

function writePrefs(patch) {
  const next = { ...readPrefs(), ...patch };
  try {
    fs.mkdirSync(path.dirname(prefPath()), { recursive: true });
    fs.writeFileSync(prefPath(), JSON.stringify(next, null, 2), 'utf8');
  } catch (error) {
    console.warn('[Prefs] 保存失败', error.message);
  }
  return next;
}

function applyPrefs() {
  const prefs = readPrefs();

  try {
    app.setLoginItemSettings({ openAtLogin: !!prefs.autoLaunch });
  } catch (error) {
    console.warn('[Prefs] 开机自启设置失败', error.message);
  }

  try {
    // 允许锁屏运行：awake 连显示器一起保持，pause 只保证 app 不被挂起
    const wantedType = prefs.lockRun === 'pause' ? 'prevent-app-suspension' : 'prevent-display-sleep';
    if (prefs.preventSleep) {
      if (sleepBlockerId === null || sleepBlockerType !== wantedType) {
        if (sleepBlockerId !== null) powerSaveBlocker.stop(sleepBlockerId);
        sleepBlockerId = powerSaveBlocker.start(wantedType);
        sleepBlockerType = wantedType;
      }
    } else if (sleepBlockerId !== null) {
      powerSaveBlocker.stop(sleepBlockerId);
      sleepBlockerId = null;
      sleepBlockerType = null;
    }
  } catch (error) {
    console.warn('[Prefs] 防休眠设置失败', error.message);
  }

  try {
    if (prefs.proxyMode === 'system') {
      session.defaultSession.setProxy({ mode: 'system' });
    } else if (prefs.proxyUrl) {
      session.defaultSession.setProxy({ proxyRules: prefs.proxyUrl });
    } else {
      session.defaultSession.setProxy({ mode: 'direct' });
    }
  } catch (error) {
    console.warn('[Prefs] 代理设置失败', error.message);
  }
}

ipcMain.handle('app-prefs-get', async () => readPrefs());

function applyPrefsPatch(patch) {
  const next = writePrefs(patch || {});
  applyPrefs();
  return next;
}

ipcMain.handle('app-prefs-set', async (_event, patch) => {
  return { ok: true, prefs: applyPrefsPatch(patch || {}) };
});

// ===== 加载日志(落盘到 %LOCALAPPDATA%/JZAI-CoWorker/logs/) =====
// 解决便携版双击运行 console 输出丢失、"无界面无法观察"的问题。
// 所有 console.log/error/warn 同步写入日志文件,并保留原控制台输出。
const LOG_DIR = path.join(process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir(), 'JZAI-CoWorker', 'logs');
try { fs.mkdirSync(LOG_DIR, { recursive: true }); } catch (_) { /* 忽略 */ }
const LOG_FILE = path.join(LOG_DIR, `main-${new Date().toISOString().slice(0, 10)}.log`);
function appendLog(level, args) {
  try {
    const msg = args.map(a => {
      if (a instanceof Error) return a.stack || a.message;
      if (typeof a === 'object') { try { return JSON.stringify(a); } catch (_) { return String(a); } }
      return String(a);
    }).join(' ');
    fs.appendFileSync(LOG_FILE, `${new Date().toISOString()} [${level}] ${msg}\n`);
  } catch (_) { /* 忽略 */ }
}
const _consoleLog = console.log.bind(console);
const _consoleError = console.error.bind(console);
const _consoleWarn = console.warn.bind(console);
console.log = (...a) => { appendLog('log', a); _consoleLog(...a); };
console.error = (...a) => { appendLog('error', a); _consoleError(...a); };
console.warn = (...a) => { appendLog('warn', a); _consoleWarn(...a); };
process.on('uncaughtException', (e) => console.error('[main] uncaughtException:', e));
process.on('unhandledRejection', (r) => console.error('[main] unhandledRejection:', r));


// 网关状态：记录最近一次状态，页面重载后补发，否则 Ctrl+R 会一直停在「正在启动」
let currentGatewayStatus = { status: 'starting' };
function pushGatewayStatus(data) {
  currentGatewayStatus = data || { status: 'unknown' };
  // 设置窗口也要知道网关状态：改渠道配置会触发网关重启，那边要显示进度
  broadcastToWindows('gateway-status', currentGatewayStatus);
}

// ===== 性能追踪系统 =====
// 用于分析启动延迟，记录关键阶段的时间戳
const perfMetrics = {
  startTime: Date.now(),
  phases: {},

  mark(phase) {
    const now = Date.now();
    const elapsed = now - this.startTime;
    this.phases[phase] = now;
    console.log(`[PERF] ${phase}: +${elapsed}ms`);

    // 如果耗时过长，发出警告
    if (elapsed > 3000) {
      console.warn(`[PERF] ${phase} 耗时过长: ${elapsed}ms`);
    }

    return elapsed;
  },

  measure(from, to) {
    const fromTime = this.phases[from];
    const toTime = this.phases[to];
    if (fromTime && toTime) {
      const duration = toTime - fromTime;
      console.log(`[PERF] ${from} -> ${to}: ${duration}ms`);
      return duration;
    }
    return null;
  },

  summary() {
    console.log('[PERF] ===== 性能总结 =====');
    console.log(`[PERF] 总启动时间: ${Date.now() - this.startTime}ms`);

    const sortedPhases = Object.entries(this.phases)
      .sort((a, b) => a[1] - b[1]);

    let prevTime = this.startTime;
    for (const [phase, time] of sortedPhases) {
      const duration = time - prevTime;
      console.log(`[PERF] ${phase}: +${duration}ms (累计: ${time - this.startTime}ms)`);
      prevTime = time;
    }
  }
};

// 记录启动开始
perfMetrics.mark('app-start');
console.log(`[main] === 启动 === electron=${process.versions.electron} node=${process.versions.node} arch=${process.arch} platform=${process.platform} cwd=${process.cwd()}`);
console.log(`[main] 日志文件: ${LOG_FILE}`);

// 状态管理
let mainWindow = null;
let tray = null;
let gatewayProcess = null;
const isDev = process.argv.includes('--dev');

// Gateway 认证 token（本地生成，每次 Gateway 重启时更新）
let currentGatewayToken = null;

// OpenClaw gateway 配置
const GATEWAY_PORT = 18789;
const GATEWAY_URL = `http://127.0.0.1:${GATEWAY_PORT}`;

// ===== 日志功能 =====

// Track renderer readiness state
let rendererReady = false;

/**
 * 发送日志到渲染进程 (仅当渲染进程已就绪)
 */
function sendLog(message, type = 'info') {
  // 只有在渲染进程就绪后才发送，避免循环依赖
  if (rendererReady && mainWindow && mainWindow.webContents && !mainWindow.webContents.isDestroyed()) {
    try {
      mainWindow.webContents.send('log-message', { message, type });
    } catch (e) {
      // IPC发送失败时忽略，不影响主进程日志
    }
  }
}

/**
 * 包装 console.log 以自动发送到渲染进程
 */
const originalLog = console.log;
const originalError = console.error;
const originalWarn = console.warn;

console.log = (...args) => {
  originalLog(...args);
  sendLog(args.join(' '), 'info');
};

console.error = (...args) => {
  const text = args.join(' ');
  originalError(...args);
  // Electron 的 webview 导航被打断（切会话、重载页面时必现）不是真错误，只留文件日志
  if (/GUEST_VIEW_MANAGER_CALL/.test(text) && /ERR_ABORTED/.test(text)) return;
  sendLog(text, 'error');
};

console.warn = (...args) => {
  originalWarn(...args);
  sendLog(args.join(' '), 'warn');
};

// 配置目录
const getUserDataPath = () => {
  // Electron app.getPath('userData') 在开发/生产环境有不同位置
  return app.getPath('userData');
};

const getOpenClawConfigPath = () => {
  // OpenClaw 使用 ~/.openclaw 目录
  const homeDir = app.getPath('home');
  return path.join(homeDir, '.openclaw');
};

const getOpenClawJsonPath = () => {
  return path.join(getOpenClawConfigPath(), 'openclaw.json');
};

const getExtensionsPath = () => {
  return path.join(getOpenClawConfigPath(), 'extensions');
};

/**
 * 随安装包分发的插件。启动时无条件覆盖到 ~/.openclaw/extensions，
 * 保证 OTA 装了新版本后，用户目录里的旧插件也会被替换。
 * marker 用于判断是否需要复制（比整目录哈希便宜）。
 */
const BUNDLED_EXTENSIONS = [
  { id: 'jianzhi-bridge', marker: 'plugin.js' },
  // 钉钉 / 飞书插件都不随包分发：需要时由 ensureXxxPlugin() 从平台下载安装。
  // 见 completeDingtalkBinding / ensureFeishuPlugin。
];

// Token 配置文件路径（用于自动激活）
const getTokenConfigPath = () => {
  const homeDir = app.getPath('home');
  return path.join(homeDir, 'jzai-config.json');
};

// 持久化 token 路径（激活后保存，用于 API 认证）
const getPersistentTokenPath = () => {
  const openclawDir = getOpenClawConfigPath();
  return path.join(openclawDir, 'jianzhi-token.json');
};

/**
 * 读取持久化 token
 * 旧版本可能把用户 JWT(eyJ...) 当作 CoWorker 凭证写入；JWT 2h 过期且 Gateway 已拒绝。
 * 检测到 JWT 时视为无效，触发重新激活流程。
 */
function readPersistentToken() {
  const tokenPath = getPersistentTokenPath();
  try {
    if (fs.existsSync(tokenPath)) {
      const content = fs.readFileSync(tokenPath, 'utf-8');
      const data = JSON.parse(content);
      if (data.token && typeof data.token === 'string' && data.token.startsWith('eyJ')) {
        console.warn('[Persistent Token] 发现旧版用户 JWT 凭据，已失效，需要重新激活');
        return null;
      }
      return data;
    }
  } catch (error) {
    console.error('[Persistent Token] 读取失败:', error);
  }
  return null;
}

/**
 * 判断一个字符串是否为旧版用户 JWT（eyJ...）。
 * CoWorker API Key 必须以 jw_ 开头；eyJ 开头的 token 已废弃且会过期。
 */
function isLegacyJwtToken(token) {
  return !!token && typeof token === 'string' && token.startsWith('eyJ');
}

/**
 * 清理过期/无效的本地凭据。
 * 如果持久化 token 是旧版用户 JWT，则同时删除 token 文件和 openclaw.json，
 * 强制进入重新激活流程，避免 stale JWT 导致 Gateway 拒绝连接。
 */
function cleanupStaleCredentials() {
  const tokenPath = getPersistentTokenPath();
  const configPath = getOpenClawJsonPath();
  let hasStaleJwt = false;

  try {
    if (fs.existsSync(tokenPath)) {
      const data = JSON.parse(fs.readFileSync(tokenPath, 'utf-8'));
      if (isLegacyJwtToken(data.token)) {
        hasStaleJwt = true;
        fs.unlinkSync(tokenPath);
        console.log('[Cleanup] 已删除过期 JWT 凭据文件:', tokenPath);
      }
    }
  } catch (error) {
    console.warn('[Cleanup] 检查凭据文件失败:', error.message);
  }

  // token 文件缺失/无效时，残留的 openclaw.json 同样会误导启动流程，一并清理。
  // 即使 token 文件有效，若 openclaw.json 里仍嵌着过期 JWT，也必须删除，否则 bridge
  // 会从 pluginConfig 读到 JWT 而被主台拒绝。
  const tokenValid = !hasStaleJwt && fs.existsSync(tokenPath);
  let configHasJwt = false;
  if (fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const cfgToken = cfg?.models?.providers?.['jianzhi-proxy']?.apiKey
        || cfg?.plugins?.entries?.['jianzhi-bridge']?.config?.token;
      if (isLegacyJwtToken(cfgToken)) configHasJwt = true;
      const mcpAuth = cfg?.mcp?.servers?.['jianzhi-kb']?.headers?.Authorization;
      if (isLegacyJwtToken(typeof mcpAuth === 'string' ? mcpAuth.replace(/^Bearer\s+/i, '') : undefined)) {
        configHasJwt = true;
      }
    } catch { /* 解析失败会在下面统一处理 */ }
  }

  if ((!tokenValid || configHasJwt) && fs.existsSync(configPath)) {
    try {
      const cfg = JSON.parse(fs.readFileSync(configPath, 'utf-8'));
      const cfgToken = cfg?.models?.providers?.['jianzhi-proxy']?.apiKey
        || cfg?.plugins?.entries?.['jianzhi-bridge']?.config?.token;
      const mcpAuth = cfg?.mcp?.servers?.['jianzhi-kb']?.headers?.Authorization;
      const mcpToken = typeof mcpAuth === 'string' ? mcpAuth.replace(/^Bearer\s+/i, '') : undefined;
      if (isLegacyJwtToken(cfgToken) || isLegacyJwtToken(mcpToken) || !tokenValid) {
        fs.unlinkSync(configPath);
        console.log('[Cleanup] 已删除过期/孤立配置 openclaw.json:', configPath);
      }
    } catch (error) {
      // 解析失败也删除，避免坏配置阻止激活
      try { fs.unlinkSync(configPath); } catch {}
      console.log('[Cleanup] 已删除无法解析的 openclaw.json:', configPath);
    }
  }

  return hasStaleJwt;
}

/**
 * 保存持久化 token
 */
function savePersistentToken(token, mainUrl, coworkerId, assignmentId) {
  const tokenPath = getPersistentTokenPath();
  try {
    fs.mkdirSync(getOpenClawConfigPath(), { recursive: true });
    fs.writeFileSync(tokenPath, JSON.stringify({ token, mainUrl, coworkerId, assignmentId }, null, 2));
    console.log('[Persistent Token] Token 已保存到:', tokenPath);
  } catch (error) {
    console.error('[Persistent Token] 保存失败:', error);
  }
}

// ===== Gateway 认证 token =====
// 独立文件：savePersistentToken 会整体覆盖 jianzhi-token.json，不能混放
const getGatewayTokenPath = () => {
  return path.join(getOpenClawConfigPath(), 'jianzhi-gateway-token.json');
};

/**
 * 读取（或首次生成）Gateway 认证 token。
 * 必须跨启动稳定，否则 webview 中 Control UI 持久化的凭据会全部失效。
 */
function loadOrCreateGatewayToken() {
  const tokenPath = getGatewayTokenPath();
  try {
    if (fs.existsSync(tokenPath)) {
      const saved = JSON.parse(fs.readFileSync(tokenPath, 'utf-8'));
      if (saved && typeof saved.token === 'string' && saved.token.length >= 32) {
        return saved.token;
      }
    }
  } catch (error) {
    console.error('[Gateway Token] 读取失败，将重新生成:', error.message);
  }

  const token = require('crypto').randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(getOpenClawConfigPath(), { recursive: true });
    fs.writeFileSync(tokenPath, JSON.stringify({ token }, null, 2), { mode: 0o600 });
    console.log('[Gateway Token] 已生成并持久化到:', tokenPath);
  } catch (error) {
    // 落盘失败时仍返回 token，本次启动可用，下次会再生成一个新的
    console.error('[Gateway Token] 持久化失败，本次使用临时 token:', error.message);
  }

  // token 是新的，webview 里 Control UI 存下的旧 gateway/device 凭据必然失效。
  // 旧版本每次启动都换 token，升级后必须清一次，否则会持续 device_token_mismatch。
  clearGatewayWebStorage();
  return token;
}

/** 清理 webview 中 gateway origin 的存储凭据（localStorage / IndexedDB 等）。 */
function clearGatewayWebStorage() {
  try {
    session.defaultSession
      .clearStorageData({ origin: GATEWAY_URL })
      .then(() => console.log('[Gateway Token] 已清理 webview 中的旧凭据'))
      .catch(err => console.warn('[Gateway Token] 清理旧凭据失败:', err.message));
  } catch (error) {
    console.warn('[Gateway Token] 清理旧凭据失败:', error.message);
  }
}

/**
 * 校正 openclaw.json 中的凭据与 gateway token。
 * 服务端下发的配置可能仍包含已过期 JWT；openclaw.json 里也可能残留旧 gateway.auth.token。
 * 在 Gateway 启动前统一替换，并刷新 meta.lastTouchedAt，避免 OpenClaw 触发自动恢复。
 */
function sanitizeOpenClawConfig(gatewayToken, persistentToken) {
  if (!gatewayToken || !persistentToken) return;
  const configPath = getOpenClawJsonPath();
  if (!fs.existsSync(configPath)) return;

  try {
    const raw = fs.readFileSync(configPath, 'utf-8');
    const cfg = JSON.parse(raw);
    let changed = false;

    // 替换模型 provider 中的 JWT
    const providerKey = cfg?.models?.providers?.['jianzhi-proxy']?.apiKey;
    if (isLegacyJwtToken(providerKey)) {
      cfg.models.providers['jianzhi-proxy'].apiKey = persistentToken;
      changed = true;
      console.log('[Gateway Config] 已替换 jianzhi-proxy apiKey 中的过期 JWT');
    }

    // 替换 MCP Authorization 头中的 JWT
    const mcpAuth = cfg?.mcp?.servers?.['jianzhi-kb']?.headers?.Authorization;
    if (typeof mcpAuth === 'string') {
      const mcpToken = mcpAuth.replace(/^Bearer\s+/i, '');
      if (isLegacyJwtToken(mcpToken)) {
        cfg.mcp.servers['jianzhi-kb'].headers.Authorization = `Bearer ${persistentToken}`;
        changed = true;
        console.log('[Gateway Config] 已替换 jianzhi-kb Authorization 中的过期 JWT');
      }
    }

    // 替换 bridge 插件配置中的 JWT
    const bridgeToken = cfg?.plugins?.entries?.['jianzhi-bridge']?.config?.token;
    if (isLegacyJwtToken(bridgeToken)) {
      cfg.plugins.entries['jianzhi-bridge'].config.token = persistentToken;
      changed = true;
      console.log('[Gateway Config] 已替换 jianzhi-bridge token 中的过期 JWT');
    }

    // 同步 gateway.auth.token，防止与 Control UI URL fragment 不一致
    if (cfg.gateway?.auth?.token !== gatewayToken) {
      if (!cfg.gateway) cfg.gateway = {};
      cfg.gateway.auth = { mode: 'token', token: gatewayToken };
      changed = true;
      console.log('[Gateway Config] 已同步 gateway.auth.token');
    }

    if (changed) {
      if (!cfg.meta) cfg.meta = {};
      cfg.meta.lastTouchedAt = new Date().toISOString();
      fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2), 'utf-8');
      console.log('[Gateway Config] openclaw.json 已校正并刷新 meta');
    }
  } catch (error) {
    console.warn('[Gateway Config] 校正 openclaw.json 失败:', error.message);
  }
}

// ===== 首次引导（onboarding）状态 =====
// 独立文件：savePersistentToken 会整体覆盖 jianzhi-token.json，不能把引导状态放进去
const getOnboardingStatePath = () => {
  return path.join(getOpenClawConfigPath(), 'jianzhi-onboarding.json');
};

const DEFAULT_ONBOARDING = { completed: false, step: 0, skipped: [], profileCompleted: false };

function readOnboardingCache() {
  try {
    const statePath = getOnboardingStatePath();
    if (fs.existsSync(statePath)) {
      return { ...DEFAULT_ONBOARDING, ...JSON.parse(fs.readFileSync(statePath, 'utf-8')) };
    }
  } catch (error) {
    console.error('[Onboarding] 本地缓存读取失败:', error.message);
  }
  return null;
}

function writeOnboardingCache(patch) {
  const merged = { ...DEFAULT_ONBOARDING, ...(readOnboardingCache() || {}), ...patch };
  try {
    fs.mkdirSync(getOpenClawConfigPath(), { recursive: true });
    fs.writeFileSync(getOnboardingStatePath(), JSON.stringify(merged, null, 2));
  } catch (error) {
    console.error('[Onboarding] 本地缓存写入失败:', error.message);
  }
  return merged;
}

async function fetchServerOnboarding(mainUrl, assignmentId) {
  if (!mainUrl || !assignmentId) return null;
  try {
    const axios = require('axios');
    const res = await axios.get(`${mainUrl}/api/cw/assignment/${assignmentId}/onboarding`, { timeout: 8000 });
    return { ...DEFAULT_ONBOARDING, ...(res.data && res.data.onboarding ? res.data.onboarding : {}) };
  } catch (error) {
    console.warn('[Onboarding] 服务端状态拉取失败，回退本地缓存:', error.message);
    return null;
  }
}

async function pushServerOnboarding(mainUrl, assignmentId, patch) {
  if (!mainUrl || !assignmentId) return null;
  try {
    const axios = require('axios');
    const res = await axios.post(`${mainUrl}/api/cw/assignment/${assignmentId}/onboarding`, patch, { timeout: 8000 });
    return { ...DEFAULT_ONBOARDING, ...(res.data && res.data.onboarding ? res.data.onboarding : {}) };
  } catch (error) {
    console.warn('[Onboarding] 服务端状态写入失败，仅保留本地缓存:', error.message);
    return null;
  }
}

function needWechatBindFrom(state) {
  if (!state) return true;
  const skipped = Array.isArray(state.skipped) ? state.skipped : [];
  return !(state.completed || skipped.includes('wechat') || skipped.includes('all'));
}

/**
 * 初始化判定的唯一来源
 * 服务端可达时以服务端为准并刷新缓存；不可达时用本地缓存，二者皆无才视为待绑定
 */
const INIT_STATE_TTL_MS = 30000;
let initStateCache = null;
let initStateAt = 0;
let initStateLogged = '';

async function resolveInitState(opts) {
  const force = !!(opts && opts.force);
  // 5 秒一次的界面刷新没必要每次都打平台接口
  if (!force && initStateCache && Date.now() - initStateAt < INIT_STATE_TTL_MS) {
    return initStateCache;
  }

  const persistentToken = readPersistentToken();
  const hasToken = !!(persistentToken && persistentToken.token);
  const hasOpenClawJson = fs.existsSync(getOpenClawJsonPath());

  if (!hasToken || !hasOpenClawJson) {
    const pending = { needEnroll: true, needWechatBind: false, coworkerId: null, assignmentId: null };
    initStateCache = pending;
    initStateAt = Date.now();
    console.log('[InitState] 需要激活 hasToken:', hasToken, 'hasOpenClawJson:', hasOpenClawJson);
    return pending;
  }

  const serverState = await fetchServerOnboarding(persistentToken.mainUrl, persistentToken.assignmentId);
  if (serverState) writeOnboardingCache(serverState);
  const state = serverState || readOnboardingCache();

  const initState = {
    needEnroll: false,
    needWechatBind: needWechatBindFrom(state),
    coworkerId: persistentToken.coworkerId || null,
    assignmentId: persistentToken.assignmentId || null,
    onboarding: state || DEFAULT_ONBOARDING,
    serverReachable: !!serverState,
  };
  initStateCache = initState;
  initStateAt = Date.now();
  // 状态没变就不再刷日志，避免每 5 秒一条
  const brief = JSON.stringify(initState);
  if (brief !== initStateLogged) {
    initStateLogged = brief;
    console.log('[InitState]', brief);
  }
  return initState;
}

/**
 * 记录微信绑定结果（主进程侧落状态，不依赖渲染进程存活）
 * 跳过/超时/失败只标记 skipped，不标记 completed，管理端待办列表仍可看到
 */
async function recordWechatState(bound) {
  const persistentToken = readPersistentToken() || {};
  const patch = bound ? { completed: true, step: 2 } : { step: 1, skipped: ['wechat'] };
  writeOnboardingCache(patch);
  await pushServerOnboarding(persistentToken.mainUrl, persistentToken.assignmentId, patch);
  console.log('[Onboarding] 微信绑定状态已记录:', bound ? 'bound' : 'skipped');
}

// ===== 自动激活逻辑 =====

/**
 * 检查是否存在 token 配置文件
 */
function hasTokenConfig() {
  const configPath = getTokenConfigPath();
  return fs.existsSync(configPath);
}

/**
 * 读取 token 配置文件
 */
function readTokenConfig() {
  const configPath = getTokenConfigPath();
  try {
    const content = fs.readFileSync(configPath, 'utf-8');
    return JSON.parse(content);
  } catch (error) {
    console.error('[Token Config] 读取失败:', error);
    return null;
  }
}

/**
 * 删除 token 配置文件（激活成功后清理）
 */
function deleteTokenConfig() {
  const configPath = getTokenConfigPath();
  try {
    if (fs.existsSync(configPath)) {
      fs.unlinkSync(configPath);
      console.log('[Token Config] 配置文件已删除');
    }
  } catch (error) {
    console.error('[Token Config] 删除失败:', error);
  }
}

/**
 * 解析并校验工作目录
 * 显式指定的目录不可用时直接报错；未指定时才退到临时目录
 */
function resolveWorkDir(workDir) {
  const explicit = !!workDir;
  let finalWorkDir = workDir || path.join(app.getPath('documents'), 'JZAI-Workspace');

  try {
    fs.mkdirSync(finalWorkDir, { recursive: true });
  } catch (err) {
    if (explicit) throw new Error(`工作目录无法创建: ${finalWorkDir}`);
    console.warn('[Enroll] 默认工作目录创建失败，使用临时目录:', err.message);
    finalWorkDir = path.join(os.tmpdir(), 'jzai-workspace');
    fs.mkdirSync(finalWorkDir, { recursive: true });
  }

  try {
    const testFilePath = path.join(finalWorkDir, '.jzai-write-test');
    fs.writeFileSync(testFilePath, 'test');
    fs.unlinkSync(testFilePath);
  } catch (err) {
    throw new Error(`工作目录不可写: ${finalWorkDir}`);
  }

  console.log('[Enroll] 工作目录:', finalWorkDir);
  return finalWorkDir;
}

/**
 * 把人格指令写入 workspace 根目录的 SOUL.md。
 * 新版 OpenClaw 移除了 agents.defaults.systemPromptOverride —— 写入未知键会让整份配置
 * 校验失败（gateway exit 78），因此人格只能走 SOUL.md 这条通道。
 * 管理台是人格的唯一来源，故覆盖写入（先备份），否则控制台改了人设永远到不了已激活的客户端。
 */
function writeSoulFile(workDir, soul) {
  const content = typeof soul === 'string' ? soul.trim() : '';
  if (!content) {
    console.log('[Soul] 未下发人格指令，跳过 SOUL.md');
    return;
  }
  try {
    const soulPath = path.join(workDir, 'SOUL.md');
    if (fs.existsSync(soulPath) && fs.readFileSync(soulPath, 'utf-8') === content) {
      console.log('[Soul] SOUL.md 无变化');
      return;
    }
    fs.mkdirSync(workDir, { recursive: true });
    if (fs.existsSync(soulPath)) {
      try { fs.copyFileSync(soulPath, soulPath + '.backup'); } catch { /* 备份失败不阻断 */ }
    }
    fs.writeFileSync(soulPath, content, 'utf-8');
    console.log(`[Soul] 人格已写入 ${soulPath} (${content.length} 字符)`);
  } catch (e) {
    console.error('[Soul] SOUL.md 写入失败:', e.message);
  }
}

/**
 * 激活的唯一实现：自动激活与手动激活共用
 */
async function applyEnrollment({ token, mainUrl, workDir }) {
  const axios = require('axios');
  const response = await axios.get(`${mainUrl}/api/coworkers/enroll`, {
    params: { token },
    timeout: 30000,
  });

  const { config, coworkerId, assignmentId, token: enrollToken } = response.data;
  const effectiveMainUrl = mainUrl || response.data.mainUrl || '';

  if (!enrollToken || (typeof enrollToken === 'string' && enrollToken.startsWith('eyJ'))) {
    console.error('[Enroll] 服务器返回了无效凭据，期望 jw_ 格式的 CoWorker API Key');
    throw new Error('服务器返回了无效凭据，请检查 AI 员工分配状态');
  }

  const openclawDir = getOpenClawConfigPath();
  const configPath = getOpenClawJsonPath();
  fs.mkdirSync(openclawDir, { recursive: true });

  let parsedConfig;
  try {
    parsedConfig = JSON.parse(config);
    if (typeof parsedConfig !== 'object' || parsedConfig === null) {
      throw new Error('配置不是有效的对象');
    }
  } catch (e) {
    console.error('[Enroll] 配置验证失败:', e.message);
    throw new Error('服务器返回的配置格式无效');
  }
  if (config.length < 100) {
    console.warn(`[Enroll] 警告: 配置内容过小 (${config.length} 字节)，可能不完整`);
  }
  console.log(`[Enroll] 配置大小: ${config.length} 字节，顶级键:`, Object.keys(parsedConfig).join(', '));

  const finalWorkDir = resolveWorkDir(workDir);

  if (fs.existsSync(configPath)) {
    try {
      fs.copyFileSync(configPath, configPath + '.backup');
      console.log('[Enroll] 已备份原配置');
    } catch (e) {
      console.warn('[Enroll] 备份失败:', e.message);
    }
  }

  // OpenClaw 配置验证不接受 ${VAR} 格式，需要替换为实际值
  let configString = JSON.stringify(parsedConfig, null, 2);
  const replacements = {
    JIANZHI_MAIN_URL: effectiveMainUrl,
    JIANZHI_CW_TOKEN: enrollToken || '',
  };
  for (const [key, value] of Object.entries(replacements)) {
    if (!value) {
      console.warn(`[Enroll] 警告: ${key} 值为空，跳过替换`);
      continue;
    }
    const pattern = new RegExp(`\\$\\{${key}\\}`, 'g');
    const replaceCount = (configString.match(pattern) || []).length;
    if (replaceCount > 0) {
      configString = configString.replace(pattern, value);
      console.log(`[Enroll] 已替换 ${key} 占位符 ${replaceCount} 次`);
    }
  }

  // 服务端下发的是面向容器的 /workspace，Windows 原生需改为真实路径
  try {
    const configObj = JSON.parse(configString);
    if (configObj.agents && configObj.agents.defaults) {
      configObj.agents.defaults.workspace = finalWorkDir;
      console.log('[Enroll] 工作目录已注入配置:', finalWorkDir);
    }
    configString = JSON.stringify(configObj, null, 2);
  } catch (e) {
    console.warn('[Enroll] 工作目录注入失败:', e.message);
  }

  const residual = configString.match(/\$\{[^}]+\}/g);
  if (residual) {
    console.warn('[Enroll] 配置中仍有占位符:', [...new Set(residual)]);
  }

  fs.writeFileSync(configPath, configString);
  console.log('[Enroll] 配置已写入');

  writeSoulFile(finalWorkDir, response.data.soul);

  savePersistentToken(enrollToken, effectiveMainUrl, coworkerId, assignmentId);

  const resourcesPath = process.resourcesPath || path.join(__dirname, '..', 'resources');
  const extensionsDir = getExtensionsPath();
  fs.mkdirSync(extensionsDir, { recursive: true });

  for (const { id } of BUNDLED_EXTENSIONS) {
    const source = path.join(resourcesPath, 'extensions', id);
    if (!fs.existsSync(source)) {
      console.warn(`[Enroll] ${id} 源码不存在:`, source);
      continue;
    }
    const target = path.join(extensionsDir, id);
    fs.mkdirSync(target, { recursive: true });
    copyDirRecursive(source, target);
    console.log(`[Enroll] ${id} 插件已复制`);
  }

  installWeChatPlugin(extensionsDir).catch(err => {
    console.warn('[Enroll] 微信插件安装失败:', err.message);
  });

  return { coworkerId, assignmentId, workDir: finalWorkDir };
}

/**
 * 执行自动激活
 */
async function autoActivate() {
  const tokenConfig = readTokenConfig();
  if (!tokenConfig || !tokenConfig.token) {
    console.log('[Auto Activate] 无有效 token 配置');
    return false;
  }

  console.log('[Auto Activate] 开始自动激活...');
  console.log('[Auto Activate] Token:', tokenConfig.token.substring(0, 6) + '...');
  console.log('[Auto Activate] MainUrl:', tokenConfig.mainUrl);

  try {
    const { coworkerId, assignmentId } = await applyEnrollment({
      token: tokenConfig.token,
      mainUrl: tokenConfig.mainUrl,
      workDir: tokenConfig.workDir,
    });

    deleteTokenConfig();

    console.log('[Auto Activate] 激活成功! CoWorker:', coworkerId, 'Assignment:', assignmentId);

    if (mainWindow) {
      mainWindow.webContents.send('activation-success', { coworkerId, assignmentId });
    }

    return true;
  } catch (error) {
    console.error('[Auto Activate] 失败:', error.message);

    if (mainWindow) {
      mainWindow.webContents.send('activation-error', { error: error.message });
    }

    return false;
  }
}

// ===== 协议注册 (jzai:// 深链) =====

const PROTOCOL_SCHEME = 'jzai';

function registerProtocol() {
  if (process.defaultSession) {
    protocol.registerHttpProtocol(PROTOCOL_SCHEME, (request) => {
      // 解析 deep link: jzai://enroll?token=XXXX
      const url = new URL(request.url);
      if (url.hostname === 'enroll') {
        const token = url.searchParams.get('token');
        if (token && mainWindow) {
          mainWindow.webContents.send('enroll-token', { token });
        }
      }
    });
  }
}

// ===== Gateway 子进程管理 =====

/**
 * 解析 node 可执行文件：优先随包分发的运行时，其次系统 PATH
 */
function resolveNodeBinary() {
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.resourcesPath || '', 'runtime', 'win-x64', 'node.exe'),
        path.join(__dirname, 'resources', 'runtime', 'win-x64', 'node.exe'),
      ]
    : [];

  for (const candidate of candidates) {
    if (candidate && fs.existsSync(candidate)) {
      console.log('[Gateway] 使用内置 Node 运行时:', candidate);
      return candidate;
    }
  }

  console.log('[Gateway] 未找到内置 Node 运行时，回退系统 PATH');
  return 'node';
}

function startGateway() {
  perfMetrics.mark('start-gateway');
  console.log('[Gateway] 启动 Gateway');

  if (gatewayProcess) {
    console.log('[Gateway] 已经在运行');
    return;
  }

  let openclawDir = null;  // 声明变量，避免 ReferenceError

  // 检查配置是否存在
  const configPath = getOpenClawJsonPath();
  if (!fs.existsSync(configPath)) {
    console.log('[Gateway] 配置不存在，等待激活...');
    perfMetrics.mark('gateway-need-activation');
    if (mainWindow) {
      pushGatewayStatus({ status: 'need-activation' });
    }
    return;
  }

  // 查找 OpenClaw 运行时
  // 优先级: resources/openclaw > cwd/openclaw
  console.log('[Gateway] ===== OpenClaw 路径查找 =====');
  console.log('[Gateway] process.resourcesPath:', process.resourcesPath);
  console.log('[Gateway] __dirname:', __dirname);
  console.log('[Gateway] process.cwd():', process.cwd());

  const openclawPaths = [
    path.join(process.resourcesPath || '', 'openclaw'),
    path.join(__dirname, '..', 'openclaw'),
    path.join(process.resourcesPath || '', 'app', 'openclaw'),  // 备选路径
  ];

  console.log('[Gateway] 搜索路径:');
  openclawPaths.forEach((p, i) => {
    const exists = fs.existsSync(p);
    console.log(`  [${i}] ${p} - ${exists ? '存在' : '不存在'}`);
    if (exists && !openclawDir) {
      openclawDir = p;
    }
  });

  // 原有循环逻辑作为备用
  for (const p of openclawPaths) {
    if (fs.existsSync(p) && !openclawDir) {
      openclawDir = p;
      break;
    }
  }

  if (!openclawDir) {
    console.error('[Gateway] 未找到 OpenClaw 运行时');
    console.error('[Gateway] 尝试的路径均不存在');
    if (mainWindow) {
      pushGatewayStatus({ status: 'error', message: '未找到 OpenClaw 运行时' });
    }
    return;
  }

  console.log('[Gateway] 找到 OpenClaw:', openclawDir);

  // 验证关键文件存在
  const openclawBin = path.join(openclawDir, 'openclaw.mjs');
  const distPath = path.join(openclawDir, 'dist');
  const entryJs = path.join(distPath, 'entry.js');

  if (!fs.existsSync(openclawBin)) {
    console.error('[Gateway] 错误: openclaw.mjs 不存在');
    if (mainWindow) {
      pushGatewayStatus({ status: 'error', message: 'OpenClaw 主程序缺失' });
    }
    return;
  }

  console.log('[Gateway] 验证: openclaw.mjs 存在');
  if (fs.existsSync(entryJs)) {
    console.log('[Gateway] 验证: dist/entry.js 存在');
  } else {
    console.warn('[Gateway] 警告: dist/entry.js 不存在（OpenClaw 可能不完整）');
  }

  console.log(`[Gateway] 启动: ${openclawBin}`);

  // 读取持久化 token 用于 API 认证
  const persistentToken = readPersistentToken();
  const gatewayEnv = { ...process.env };

  // jianzhi-bridge 插件使用的环境变量（如果有持久化 token）
  if (persistentToken && persistentToken.token) {
    gatewayEnv.JIANZHI_CW_TOKEN = persistentToken.token;
    gatewayEnv.JIANZHI_MAIN_URL = persistentToken.mainUrl;
    gatewayEnv.JIANZHI_COWORKER_ID = persistentToken.coworkerId;
    console.log('[Gateway] 使用持久化 token 设置 jianzhi-bridge 环境变量');
  }

  // Gateway 认证 token：必须跨启动保持稳定。
  // webview partition 会持久化 Control UI 存下的 gateway token 与 device token，
  // 每次启动换新 token 会让上一次的凭据全部失效（token_mismatch / device_token_mismatch）。
  currentGatewayToken = loadOrCreateGatewayToken();
  gatewayEnv.OPENCLAW_GATEWAY_TOKEN = currentGatewayToken;
  console.log('[Gateway] 使用认证 token (长度:', currentGatewayToken.length, ')');

  // 校正磁盘上 openclaw.json 的凭据：服务端下发/旧版本残留可能仍含过期 JWT，
  // gateway.auth.token 也可能与当前 token 不一致，必须在 Gateway 读取前修复。
  sanitizeOpenClawConfig(currentGatewayToken, persistentToken?.token);

  // 不再把 gateway.auth 写入 openclaw.json：
  // 1. Gateway 会优先读取 OPENCLAW_GATEWAY_TOKEN env；
  // 2. Control UI 从 URL fragment 取 currentGatewayToken，两者同源；
  // 3. 写入 config 会触发 OpenClaw 的 missing-meta-vs-last-good 自动恢复，
  //    把 gateway.auth.token 恢复成旧备份里的 token，反而导致 token_mismatch。

  // 启动 gateway 子进程
  const nodeBinary = resolveNodeBinary();
  gatewayProcess = spawn(nodeBinary, [openclawBin, 'gateway', 'run'], {
    cwd: openclawDir,
    stdio: 'pipe',
    env: gatewayEnv,
  });

  // 用于跟踪Gateway是否已发送ready信号
  let gatewayReadySent = false;
  let readyProbeTimer = null;
  let readyDeadline = 0;
  let spawnErrorSent = false;

  const stopReadyProbe = () => {
    if (readyProbeTimer) {
      clearTimeout(readyProbeTimer);
      readyProbeTimer = null;
    }
  };

  const emitRunning = (source) => {
    if (gatewayReadySent) return;
    gatewayReadySent = true;
    stopReadyProbe();
    console.log(`[Gateway] ${source} → 发送 running`);
    if (mainWindow) {
      pushGatewayStatus({ status: 'running' });
    }
  };

  // TCP 探测：只有真正 accept 到 GATEWAY_PORT 才算 running。
  // 不再用固定超时后备谎报——冷启在客户机上可能超过 2 分钟，谎报会导致 renderer
  // 抢先加载 UI 触发 ERR_CONNECTION_REFUSED，最后停在空白页。
  const PROBE_INTERVAL = 2000;
  const PROBE_TOTAL_MS = 5 * 60 * 1000;
  const probeGatewayReady = () => {
    if (gatewayReadySent) return;
    if (!gatewayProcess || gatewayProcess.killed) return;
    if (Date.now() > readyDeadline) {
      console.error('[Gateway] 5 分钟内未监听端口，放弃等待');
      if (mainWindow) {
        pushGatewayStatus({
          status: 'error',
          reason: 'READY_TIMEOUT',
          message: `Gateway 启动超过 5 分钟仍未监听 ${GATEWAY_PORT} 端口，请查看日志`,
        });
      }
      return;
    }
    const net = require('net');
    const socket = net.createConnection({ host: '127.0.0.1', port: GATEWAY_PORT, timeout: 1500 });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { socket.destroy(); } catch { /* ignore */ }
      if (ok) {
        emitRunning('TCP 探测已连通');
      } else {
        readyProbeTimer = setTimeout(probeGatewayReady, PROBE_INTERVAL);
      }
    };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.once('timeout', () => done(false));
  };

  gatewayProcess.on('error', (err) => {
    console.error('[Gateway] 子进程启动失败:', err.message);
    gatewayProcess = null;
    spawnErrorSent = true;

    stopReadyProbe();

    const runtimeMissing = err.code === 'ENOENT';
    if (mainWindow) {
      pushGatewayStatus({
        status: 'error',
        reason: runtimeMissing ? 'RUNTIME_MISSING' : 'SPAWN_FAILED',
        message: runtimeMissing
          ? `未找到 Node 运行时（${nodeBinary}），请安装 Node.js 或使用完整安装包`
          : `运行时启动失败: ${err.message}`,
      });
    }
  });

  // bridge 凭据被主台拒绝时是终局错误：重连再多次也不会恢复，
  // 用户只会看到"人格不生效"这类间接症状，必须显式提示重新激活。
  const detectCredentialFailure = (chunk) => {
    if (!chunk.includes('CREDENTIAL_FAILURE')) return;
    console.error('[Gateway] bridge 凭据失效，需重新激活');
    if (mainWindow) {
      pushGatewayStatus({
        status: 'error',
        reason: 'CREDENTIAL_INVALID',
        message: '主台拒绝了本机凭据（已失效或被吊销），请重新激活 AI 员工',
      });
    }
  };

  gatewayProcess.stdout.on('data', (data) => {
    console.log(`[Gateway stdout] ${data}`);
    if (data.includes('[gateway] ready')) {
      emitRunning('stdout 检测到 ready');
    }
    detectCredentialFailure(String(data));
  });

  gatewayProcess.stderr.on('data', (data) => {
    const text = String(data);
    // openclaw 和插件大量用 console.error 打正常信息（状态变更、预热超时、SDK 说明），
    // 全部当错误会让日志面板一片红。按内容判断，真错误才走 error 通道。
    const looksLikeError = /error|fail|exception|invalid|cannot|denied|refused|crashed|fatal|unhandled/i.test(text);
    if (looksLikeError) console.error(`[Gateway stderr] ${text}`);
    else console.log(`[Gateway stderr] ${text}`);
    if (text.includes('[gateway] ready')) {
      emitRunning('stderr 检测到 ready');
    }
    detectCredentialFailure(text);
  });

  gatewayProcess.on('close', (code) => {
    console.log(`[Gateway] 进程退出，code: ${code}`);
    gatewayProcess = null;

    stopReadyProbe();

    if (mainWindow && !spawnErrorSent) {
      pushGatewayStatus({ status: 'stopped', code });
    }
  });

  if (mainWindow) {
    pushGatewayStatus({ status: 'starting' });
  }

  // 启动 TCP 探测；stdout 命中 ready 信号会更早触发 emitRunning。
  readyDeadline = Date.now() + PROBE_TOTAL_MS;
  readyProbeTimer = setTimeout(probeGatewayReady, PROBE_INTERVAL);
}

function stopGateway() {
  if (gatewayProcess && !gatewayProcess.killed) {
    console.log('[Gateway] 停止进程 PID:', gatewayProcess.pid);
    try {
      // 先尝试优雅关闭
      gatewayProcess.kill('SIGTERM');

      // 等待一小段时间后强制关闭
      const forceKill = setTimeout(() => {
        if (gatewayProcess && !gatewayProcess.killed) {
          console.warn('[Gateway] 进程未响应SIGTERM，强制关闭');
          try {
            gatewayProcess.kill('SIGKILL');
          } catch (e) {
            // 进程可能已经退出
          }
        }
      }, 2000);

      // 监听进程退出
      gatewayProcess.once('exit', () => {
        clearTimeout(forceKill);
        console.log('[Gateway] 进程已退出');
      });
    } catch (e) {
      console.error('[Gateway] 停止进程失败:', e);
    }
  }
  // 立即清除引用，避免残留
  gatewayProcess = null;
}

// ===== 托盘 =====

let trayEnabled = false; // 跟踪托盘是否成功创建

function createTray() {
  const trayIcon = path.join(__dirname, 'assets', 'tray-icon.png');

  // 尝试使用现有的图标文件作为托盘图标
  const fallbackIcon = path.join(__dirname, 'assets', 'icon.png');

  let iconToUse = trayIcon;
  if (!fs.existsSync(trayIcon)) {
    if (fs.existsSync(fallbackIcon)) {
      iconToUse = fallbackIcon;
      console.warn('[Tray] tray-icon.png 不存在，使用 icon.png 作为替代');
    } else {
      console.error('[Tray] 找不到托盘图标文件，托盘功能将禁用');
      console.error('[Tray] 关闭窗口将直接退出应用');
      return;
    }
  }

  try {
    tray = new Tray(iconToUse);
    trayEnabled = true;
    console.log('[Tray] 托盘创建成功');

    const contextMenu = Menu.buildFromTemplate([
      { label: '显示窗口', click: () => mainWindow?.show() },
      { label: '状态: 运行中', enabled: false },
      { type: 'separator' },
      { label: '退出', click: () => app.quit() },
    ]);

    tray.setToolTip('见智 CoWorker');
    tray.setContextMenu(contextMenu);

    tray.on('click', () => {
      if (mainWindow) {
        if (mainWindow.isVisible()) {
          mainWindow.hide();
        } else {
          mainWindow.show();
        }
      }
    });
  } catch (e) {
    console.error('[Tray] 创建失败:', e.message);
    console.error('[Tray] 关闭窗口将直接退出应用');
    trayEnabled = false;
  }
}

// ===== 窗口管理 =====

/**
 * 加载渲染页并绕开缓存。
 * index.html 一旦被 Chromium 缓存，它里面 <link> 引用的样式表也跟着用旧版本，
 * 表现就是「改了 CSS、重开客户端还是老样子」。每次加载带一个不同的 query 即可。
 */
function loadRendererPage(win, htmlPath, extra) {
  const options = { query: { v: String(Date.now()) } };
  if (extra && extra.hash) options.hash = extra.hash;
  return win.loadFile(htmlPath, options);
}

function createWindow() {
  perfMetrics.mark('create-window-start');
  console.log(`[main] createWindow 开始: __dirname=${__dirname} resourcesPath=${process.resourcesPath}`);
  mainWindow = new BrowserWindow({
    width: 1000,
    height: 700,
    minWidth: 800,
    minHeight: 600,
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webviewTag: true,
    },
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    // 系统标题栏让位给外壳顶栏：颜色由 setTitleBarOverlay 跟随主题切换，
    // 否则 Windows 的「强调色显示在标题栏」会把标题栏染成蓝色/紫色，和界面脱节。
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: THEME_COLORS.light.bar, symbolColor: THEME_COLORS.light.symbol, height: 34 },
  });

  // 隐藏系统菜单栏（File / Edit / Help），界面自带所有入口
  // 仅 setMenuBarVisibility 时按 Alt 仍会浮出，这里直接移除应用菜单
  Menu.setApplicationMenu(null);
  mainWindow.setMenuBarVisibility(false);

  // 加载品牌壳页面 (P1: 简化版，直接显示 webview)
  const htmlPath = path.join(__dirname, 'renderer', 'index.html');
  console.log(`[main] loadFile: ${htmlPath} exists=${fs.existsSync(htmlPath)}`);
  perfMetrics.mark('load-file-start');
  // 给页面 URL 带一个每次启动都不同的 query：index.html 本身被缓存时，
  // 里面引用的样式表也会跟着停留在旧版本，改完 CSS 重开还是老样子。
  loadRendererPage(mainWindow, htmlPath);

  // 渲染进程加载诊断:加载失败/渲染错误/崩溃全部落盘,便于"无界面"时定位
  mainWindow.webContents.on('did-fail-load', (_e, code, desc, url) => {
    console.error(`[renderer] did-fail-load code=${code} desc=${desc} url=${url}`);
    perfMetrics.mark('load-fail');
  });
  mainWindow.webContents.on('did-finish-load', () => {
    perfMetrics.mark('load-finish');
    console.log('[renderer] did-finish-load 页面加载完成');
    rendererReady = true; // 标记渲染进程就绪，可以发送IPC消息
    // 页面重载（Ctrl+R）后补发当前网关状态，否则渲染层收不到 running 会一直卡启动页
    setTimeout(() => pushGatewayStatus(currentGatewayStatus), 300);
    // 顶栏按钮点不动的排查手段：命中测试异常时把现场写到 userData，正常不产生文件
    setTimeout(() => runUiSelfCheck(mainWindow), 10000);
  });

  // 添加超时检测：如果10秒内页面仍未加载完成，记录警告
  const loadTimeout = setTimeout(() => {
    if (!rendererReady) {
      console.error('[RENDERER-TIMEOUT] 页面加载超过10秒未完成！');
      console.error('[RENDERER-TIMEOUT] 可能原因：渲染进程崩溃、JavaScript错误或资源加载失败');
      perfMetrics.summary();
      // 尝试打开DevTools进行调试
      if (mainWindow && !mainWindow.webContents.isDestroyed()) {
        console.log('[RENDERER-TIMEOUT] 尝试打开DevTools...');
        mainWindow.webContents.openDevTools();
      }
    }
  }, 10000);

  mainWindow.webContents.on('did-finish-load', () => {
    clearTimeout(loadTimeout);
  });

  mainWindow.webContents.on('render-process-gone', (_e, details) => {
    console.error('[renderer] render-process-gone', details);
    console.error('[renderer] 崩溃原因:', JSON.stringify(details));
    rendererReady = false;

    // 如果渲染进程崩溃，尝试重启窗口
    console.error('[renderer] 渲染进程崩溃，5秒后尝试重启窗口...');
    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        console.log('[renderer] 重新加载页面...');
        mainWindow.reload();
      } else {
        console.log('[renderer] 窗口已销毁，创建新窗口...');
        createWindow();
      }
    }, 5000);
  });
  mainWindow.webContents.on('unresponsive', () => console.error('[renderer] unresponsive'));
  mainWindow.webContents.on('responsive', () => console.log('[renderer] responsive'));

  // 添加进程信息日志，帮助诊断多进程问题
  console.log('[PROCESS] 主进程 PID:', process.pid);
  console.log('[PROCESS] Electron 版本:', process.versions.electron);
  console.log('[PROCESS] Node 版本:', process.versions.node);
  console.log('[PROCESS] Chrome 版本:', process.versions.chrome);
  console.log('[PROCESS] 平台:', process.platform, '架构:', process.arch);

  // 开发模式打开 DevTools
  if (isDev) {
    mainWindow.webContents.openDevTools();
  }

  // 临时调试：发布版本也打开 DevTools (按 F12 或 Ctrl+Shift+I)
  mainWindow.webContents.on('devtools-opened', () => {
    console.log('[main] DevTools opened');
  });
  // 全局快捷键：F12 调试；Ctrl/Cmd+R 只重载前端（不动网关进程）
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F12' || (input.control && input.shift && input.key === 'I')) {
      mainWindow.webContents.toggleDevTools();
      return;
    }
    if ((input.control || input.meta) && !input.shift && input.key.toLowerCase() === 'r') {
      // 改样式/渲染层代码后用它，省掉整包重启；网关进程不受影响
      event.preventDefault();
      console.log('[Window] Ctrl+R 重载前端');
      mainWindow.webContents.reloadIgnoringCache();
    }
  });

  // 焦点在聊天区的 webview 里时，按键先落到 guest，主窗口收不到 before-input-event，
  // 表现为「按了 Ctrl+R 样式却没变」。给挂上来的 guest 补一份同样的处理。
  mainWindow.webContents.on('did-attach-webview', (_event, guest) => {
    guest.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      if (input.key === 'F12' || (input.control && input.shift && input.key === 'I')) {
        event.preventDefault();
        mainWindow.webContents.toggleDevTools();
        return;
      }
      if ((input.control || input.meta) && !input.shift && input.key.toLowerCase() === 'r') {
        event.preventDefault();
        console.log('[Window] Ctrl+R（webview 内）重载前端');
        mainWindow.webContents.reloadIgnoringCache();
      }
    });
  });

  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  // 关闭窗口：按偏好最小化到托盘，否则退出
  mainWindow.on('close', (event) => {
    const prefs = readPrefs();
    if (prefs.trayMinimize && !app.isQuitting && trayEnabled) {
      event.preventDefault();
      mainWindow.hide();
      console.log('[Window] 已最小化到托盘');
      return;
    }
    console.log('[Window] 窗口关闭，退出应用');
    app.quit();
  });

  // 等待窗口加载完成后启动 gateway
  mainWindow.webContents.on('did-finish-load', async () => {
    perfMetrics.mark('window-ready');
    perfMetrics.measure('window-creation', 'create-window-start', 'window-ready');
    perfMetrics.measure('app-to-ready', 'app-start', 'window-ready');

    // 检查是否需要激活
    const configPath = getOpenClawJsonPath();
    const needsActivation = !fs.existsSync(configPath);

    if (needsActivation) {
      perfMetrics.mark('activation-need');
      console.log('[PERF] 需要激活');
      pushGatewayStatus({ status: 'need-activation' });
    } else {
      perfMetrics.mark('gateway-start-request');
      // 每次启动都刷新打包插件，OTA 装完的修复才能真正落到 ~/.openclaw/extensions
      refreshBundledExtensions();
      // 钉钉插件不再随包分发：已经绑过通道但插件丢了（换机器 / 清过用户目录）时补装。
      // 只在确实配过通道时才尝试，且下载失败也不影响 gateway 起来。
      if (isDingtalkChannelConfigured()) {
        try {
          await ensureDingtalkPlugin();
        } catch (err) {
          console.warn('[DingTalk] 启动补装插件失败:', err.message);
        }
      }
      console.log('[PERF] 启动 Gateway');
      startGateway();
    }
  });
}

// ===== IPC 事件处理 =====

// 激活处理: renderer 发送 token，主进程调用 enroll API
ipcMain.handle('enroll', async (event, { token, mainUrl, workDir }) => {
  try {
    const { coworkerId, assignmentId } = await applyEnrollment({ token, mainUrl, workDir });

    // 激活成功后确保 Gateway 正在运行（已在运行则不重启）
    setTimeout(() => {
      if (!gatewayProcess) {
        console.log('[Enroll] Gateway 未运行，启动 Gateway');
        startGateway();
      } else {
        console.log('[Enroll] Gateway 已在运行，发送 running 状态');
        if (mainWindow) {
          pushGatewayStatus({ status: 'running' });
        }
      }
    }, 500);

    return { success: true, coworkerId, assignmentId };
  } catch (error) {
    console.error('[Enroll] 失败:', error.message);
    return { success: false, error: error.message };
  }
});

// 设置 mainUrl (用于 enroll 调用)
ipcMain.handle('set-main-url', async (event, { mainUrl }) => {
  // TODO: 持久化 mainUrl
  return { success: true };
});

// 退出应用
ipcMain.handle('quit-app', () => {
  app.quit();
});

// 辅助: 递归复制目录
function copyDirRecursive(src, dest) {
  const entries = fs.readdirSync(src, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyDirRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
    }
  }
}

/**
 * 无条件刷新打包内自带的插件到 ~/.openclaw/extensions。
 * enroll() 只在首次激活时复制一次，OTA 装了新客户端也不会更新用户目录下的老插件；
 * 因此每次启动都要用打包版本覆盖，才能让插件里的修复真正生效。
 * 微信插件不在这个列表里 —— 它走自己的安装/守护流程。
 */
function refreshBundledExtensions() {
  for (const ext of BUNDLED_EXTENSIONS) {
    try {
      refreshOneBundledExtension(ext);
    } catch (err) {
      console.error(`[Extensions] 刷新 ${ext.id} 失败:`, err.message);
    }
  }
}

function refreshOneBundledExtension({ id, marker }) {
  const resourcesPath = process.resourcesPath || path.join(__dirname, '..', 'resources');
  const source = path.join(resourcesPath, 'extensions', id);
  const extensionsDir = getExtensionsPath();
  fs.mkdirSync(extensionsDir, { recursive: true });
  const target = path.join(extensionsDir, id);
  if (!fs.existsSync(source)) {
    console.warn(`[Extensions] 打包资源中缺少 ${id}，跳过刷新:`, source);
    return;
  }

  // 用入口文件的 mtime + size 做便宜的差异判定
  const srcMarker = path.join(source, marker);
  const tgtMarker = path.join(target, marker);
  if (fs.existsSync(srcMarker) && fs.existsSync(tgtMarker)) {
    const s = fs.statSync(srcMarker);
    const t = fs.statSync(tgtMarker);
    if (s.size === t.size && Math.abs(s.mtimeMs - t.mtimeMs) < 1000) {
      console.log(`[Extensions] ${id} 已是最新，跳过刷新`);
      return;
    }
  }
  fs.mkdirSync(target, { recursive: true });
  copyDirRecursive(source, target);
  // 对齐 mtime，便于下次判定
  if (fs.existsSync(srcMarker)) {
    const s = fs.statSync(srcMarker);
    try {
      fs.utimesSync(tgtMarker, s.atime, s.mtime);
    } catch { /* 目标文件可能尚未落盘，下次启动再对齐 */ }
  }
  console.log(`[Extensions] ${id} 已刷新到最新版本`);
}

// ===== 微信插件安装 =====

/**
 * 安装微信插件
 * 使用 npx 安装 @tencent-weixin/openclaw-weixin
 */
async function installWeChatPlugin(extensionsDir) {
  const wechatDir = path.join(extensionsDir, 'openclaw-weixin');

  // 检查是否已安装
  if (fs.existsSync(wechatDir) && fs.existsSync(path.join(wechatDir, 'package.json'))) {
    console.log('[WeChat] 微信插件已安装，跳过');
    return true;
  }

  // 优先：从打包资源复制（零网络、零 cmd 权限，绕开便携版 spawnSync cmd.exe EACCES）
  const bundledDir = path.join(
    process.resourcesPath || path.join(__dirname, '..', 'resources'),
    'extensions',
    'openclaw-weixin',
  );
  if (fs.existsSync(bundledDir) && fs.existsSync(path.join(bundledDir, 'package.json'))) {
    try {
      fs.mkdirSync(wechatDir, { recursive: true });
      copyDirRecursive(bundledDir, wechatDir);
      console.log('[WeChat] 微信插件已从打包资源复制');
      return true;
    } catch (copyError) {
      console.warn('[WeChat] 从打包资源复制失败，回退运行时安装:', copyError.message);
    }
  } else {
    console.warn('[WeChat] 打包资源未预装 openclaw-weixin，回退运行时安装');
  }

  // Fallback：npx / npm（需 cmd.exe 权限与公网，便携版常因 EACCES 失败）
  console.log('[WeChat] 安装微信插件(npx)...');

  try {
    const { execSync } = require('child_process');
    fs.mkdirSync(wechatDir, { recursive: true });

    // 使用 npx 安装微信插件
    execSync('npx -y @tencent-weixin/openclaw-weixin-cli install', {
      cwd: extensionsDir,
      stdio: 'pipe',
    });

    console.log('[WeChat] 微信插件安装成功');
    return true;
  } catch (error) {
    console.error('[WeChat] 微信插件安装失败:', error.message);

    // 尝试使用 npm 安装
    try {
      const { execSync } = require('child_process');
      execSync('npm install @tencent-weixin/openclaw-weixin --save --no-fund --no-audit', {
        cwd: wechatDir,
        stdio: 'pipe',
      });
      console.log('[WeChat] 微信插件 npm 安装成功');
      return true;
    } catch (npmError) {
      console.error('[WeChat] 微信插件 npm 安装也失败:', npmError.message);
      return false;
    }
  }
}

// ===== 微信登录 =====

let wechatLoginProcess = null;
// 最近一次二维码：渲染层切换 tab / 重复点击时直接回放，不重复拉起 CLI
let lastWechatQr = null;

/**
 * 把微信授权链接渲染成 PNG data URL。
 * 用 openclaw 自带的 qrcode 库在本地出图：私有化部署常常没有外网，
 * 走在线二维码服务会在扫码这一步直接失败。
 */
let qrCodeLib;
function getQrCodeLib(openclawDir) {
  if (qrCodeLib !== undefined) return qrCodeLib;
  try {
    qrCodeLib = require(path.join(openclawDir, 'node_modules', 'qrcode'));
  } catch (err) {
    console.warn('[WeChat Login] 本地 qrcode 库不可用:', err.message);
    qrCodeLib = null;
  }
  return qrCodeLib;
}

async function buildWechatQrPayload(openclawDir, qrUrl) {
  const payload = { qrUrl, qrDataUrl: '' };
  const lib = getQrCodeLib(openclawDir);
  if (lib && typeof lib.toDataURL === 'function') {
    try {
      payload.qrDataUrl = await lib.toDataURL(qrUrl, {
        margin: 1,
        width: 360,
        color: { dark: '#1A1D26', light: '#FFFFFF' },
      });
    } catch (err) {
      console.warn('[WeChat Login] 二维码本地渲染失败:', err.message);
    }
  }
  lastWechatQr = Object.assign({}, payload, { at: Date.now() });
  return payload;
}

/**
 * 执行微信登录（显示二维码）
 * 通过 spawn 执行 openclaw channels login 命令
 */
ipcMain.handle('wechat-login', async (event) => {
  // 已有登录进程在等待扫码：回放最近的二维码，避免重复 spawn
  if (wechatLoginProcess && !wechatLoginProcess.killed) {
    console.log('[WeChat Login] 已有登录进程，回放二维码');
    if (lastWechatQr && mainWindow && mainWindow.webContents) {
      broadcastToWindows('wechat-login-qrcode', lastWechatQr);
    }
    return { success: true, reused: true };
  }

  // 检查 Gateway 是否运行
  if (!gatewayProcess || gatewayProcess.killed) {
    console.error('[WeChat Login] Gateway 未运行');
    return { success: false, error: 'Gateway 未运行，请先完成激活' };
  }

  // 查找 OpenClaw 运行时
  const openclawPaths = [
    path.join(process.resourcesPath || '', 'openclaw'),
    path.join(__dirname, '..', 'openclaw'),
  ];

  let openclawDir = null;
  for (const p of openclawPaths) {
    if (fs.existsSync(p)) {
      openclawDir = p;
      break;
    }
  }

  if (!openclawDir) {
    console.error('[WeChat Login] 未找到 OpenClaw 运行时');
    return { success: false, error: '未找到 OpenClaw 运行时' };
  }

  const openclawBin = path.join(openclawDir, 'openclaw.mjs');

  // 检查微信插件是否安装
  const wechatDir = path.join(getExtensionsPath(), 'openclaw-weixin');
  if (!fs.existsSync(wechatDir)) {
    console.warn('[WeChat Login] 微信插件未安装，尝试安装...');
    const installed = await installWeChatPlugin(getExtensionsPath());
    if (!installed) {
      return { success: false, error: '微信插件安装失败' };
    }
  }

  console.log('[WeChat Login] 启动微信登录流程...');

  // 启动登录进程
  try {
    const { spawn } = require('child_process');

    wechatLoginProcess = spawn(resolveNodeBinary(), [openclawBin, 'channels', 'login', '--channel', 'openclaw-weixin'], {
      cwd: openclawDir,
      stdio: 'pipe',
      env: { ...process.env, JIANZHI_CW_TOKEN: readPersistentToken()?.token || '' },
    });

    let loginSuccess = false;
    let qrCodeData = '';
    let qrCodeSent = false;

    // 捕获输出
    wechatLoginProcess.stdout.on('data', (data) => {
      const output = data.toString();
      console.log('[WeChat Login]', output);

      // 检查是否包含二维码链接（通常是 https://open.weixin.qq.com/... 或类似的链接）
      const urlMatch = output.match(/https:\/\/[^\s一-龥]+/gi);
      if (urlMatch && urlMatch.length > 0) {
        for (const url of urlMatch) {
          if (url.includes('weixin') || url.includes('wx')) {
            console.log('[WeChat Login] 发现二维码链接:', url);
            qrCodeData = url;

            // 发送二维码到渲染进程（优先本地渲染的 data URL，失败再退回链接）
            if (!qrCodeSent) {
              qrCodeSent = true;
              buildWechatQrPayload(openclawDir, url).then((payload) => {
                console.log('[WeChat Login] 发送二维码到渲染进程');
                if (mainWindow && mainWindow.webContents) {
                  broadcastToWindows('wechat-login-qrcode', payload);
                }
              });
            }
            break;
          }
        }
      }

      // 检查登录成功标识
      if (output.toLowerCase().includes('success') || output.toLowerCase().includes('登录成功') || output.includes('已登录')) {
        loginSuccess = true;
      }
    });

    wechatLoginProcess.stderr.on('data', (data) => {
      console.error('[WeChat Login stderr]', data.toString());
      // 不再发送错误输出到渲染进程，保持界面干净
    });

    wechatLoginProcess.on('close', (code) => {
      console.log(`[WeChat Login] 进程退出，code: ${code}`);
      wechatLoginProcess = null;
      lastWechatQr = null;

      const bound = loginSuccess || code === 0;
      // 主进程侧先落状态，不依赖渲染进程存活
      recordWechatState(bound).catch(err => {
        console.warn('[WeChat Login] 状态记录失败:', err.message);
      });

      if (mainWindow && mainWindow.webContents) {
        if (bound) {
          broadcastToWindows('wechat-login-success', {});
        } else {
          broadcastToWindows('wechat-login-error', { error: '登录未完成或超时' });
        }
      }
    });

    // 设置超时（5分钟）
    setTimeout(() => {
      if (wechatLoginProcess && !wechatLoginProcess.killed) {
        console.log('[WeChat Login] 超时，终止进程');
        wechatLoginProcess.kill();
        wechatLoginProcess = null;

        recordWechatState(false).catch(err => {
          console.warn('[WeChat Login] 状态记录失败:', err.message);
        });

        if (mainWindow && mainWindow.webContents) {
          broadcastToWindows('wechat-login-timeout', {});
        }
      }
    }, 5 * 60 * 1000);

    return { success: true };
  } catch (error) {
    console.error('[WeChat Login] 启动失败:', error.message);
    return { success: false, error: error.message };
  }
});

/**
 * 取消微信登录
 */
ipcMain.handle('wechat-login-cancel', async () => {
  const hadProcess = wechatLoginProcess && !wechatLoginProcess.killed;
  if (hadProcess) {
    console.log('[WeChat Login] 用户取消登录');
    wechatLoginProcess.kill();
    wechatLoginProcess = null;
  }
  lastWechatQr = null;
  // 无论是否有进程在跑都记录跳过，否则下次启动会重复引导
  // 本地缓存是同步写入的，服务端推送不阻塞界面
  recordWechatState(false).catch(err => {
    console.warn('[WeChat Login] 状态记录失败:', err.message);
  });
  return { success: true };
});

// ===== 钉钉扫码绑定 =====
// 走钉钉设备授权（扫码建机器人）的三个无鉴权接口，流程与 dingtalk-connector 插件一致，
// 但这里不 import 插件代码：不依赖插件是否加载、也不关心它的终端二维码实现。
const DINGTALK_REGISTRATION_BASE_URL =
  process.env.DINGTALK_REGISTRATION_BASE_URL || 'https://oapi.dingtalk.com';
const DINGTALK_REGISTRATION_SOURCE =
  process.env.DINGTALK_REGISTRATION_SOURCE || 'DING_DWS_CLAW';
// 钉钉默认给 7200s，界面挂着没意义，客户端压到 5 分钟
const DINGTALK_LOGIN_MAX_SECONDS = 300;

// 同一时刻只允许一个扫码会话
let dingtalkLoginSession = null;

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function sendToRenderer(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed() && mainWindow.webContents) {
    mainWindow.webContents.send(channel, payload);
  }
}

/** 钉钉 OAPI 统一响应判定：errcode 必须为 0 */
function assertDingtalkOk(data, action) {
  if (!data || data.errcode !== 0) {
    const errmsg = (data && data.errmsg) || 'unknown error';
    const errcode = data && data.errcode !== undefined ? data.errcode : 'N/A';
    throw new Error(`[${action}] ${errmsg} (errcode=${errcode})`);
  }
  return data;
}

async function dingtalkRegistrationPost(pathname, body, signal) {
  const axios = require('axios');
  const response = await axios.post(`${DINGTALK_REGISTRATION_BASE_URL}${pathname}`, body, {
    timeout: 15000,
    signal,
    headers: { 'Content-Type': 'application/json' },
  });
  return response.data;
}

/**
 * 把通道配置写进本地 openclaw.json。
 * channels 现在由客户端管理：平台那份只留档，桥接不再下发（见 jianzhi-bridge 的过滤逻辑）。
 */
function writeLocalChannelConfig(channelId, body) {
  try {
    const p = getOpenClawJsonPath();
    const cfg = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
    if (!cfg.channels) cfg.channels = {};
    if (body && body.enabled === false) {
      delete cfg.channels[channelId];
    } else {
      cfg.channels[channelId] = Object.assign({}, cfg.channels[channelId] || {}, body || {});
    }
    fs.writeFileSync(p, JSON.stringify(cfg, null, 2), 'utf8');
    console.log('[Channel] 本地通道配置已更新:', channelId);
    return true;
  } catch (err) {
    console.warn('[Channel] 写本地通道配置失败:', err.message);
    return false;
  }
}

/**
 * 把钉钉通道配置写到平台（留档用）。
 * 本地那份才是运行依据，先生效再看平台写没写成功。
 */
async function putChannelConfig(channelId, body) {
  const axios = require('axios');
  const persisted = readPersistentToken();

  if (!persisted || !persisted.token) {
    throw new Error('未找到 CoWorker 凭据，请重新激活客户端');
  }
  if (isLegacyJwtToken(persisted.token)) {
    throw new Error('本地凭据已失效，请重新激活客户端');
  }

  const mainUrl = String(persisted.mainUrl || '').replace(/\/+$/, '');
  if (!mainUrl) {
    throw new Error('未找到服务器地址，请重新激活客户端');
  }

  const url = `${mainUrl}/api/cw/config/channel/${encodeURIComponent(channelId)}`;

  // 通道以本地为准：先落地，再去平台留档。平台写失败只影响后台可见性，不影响生效。
  writeLocalChannelConfig(channelId, body);

  try {
    const response = await axios.put(url, body, {
      timeout: 15000,
      headers: {
        Authorization: `Bearer ${persisted.token}`,
        'Content-Type': 'application/json',
      },
    });
    return response.data || {};
  } catch (error) {
    const apiMessage = error.response && error.response.data && error.response.data.message;
    console.warn(`[Channel] 平台留档失败（本地已生效）: ${apiMessage || error.message}`);
    return { ok: true, localOnly: true };
  }
}

async function putDingtalkChannelConfig(body) {
  return putChannelConfig('dingtalk-connector', body);
}

/**
 * 读取平台已保存的钉钉通道配置（凭据为脱敏值）。
 * 平台 GET /api/cw/config/channel/:channelId 只返回 clientId / clientSecret 的掩码，
 * 明文永不下发，界面只能显示"已设置"与首尾各 4 位。
 */
function maskSecret(v) {
  const str = String(v || '');
  if (!str) return '';
  if (str.length <= 8) return str.slice(0, 2) + '****';
  return str.slice(0, 4) + '****' + str.slice(-4);
}

/**
 * 读取钉钉通道配置（本地为准，密钥脱敏）。
 * 返回结构对齐平台老接口，前端不用改：{ ok, channelId, configured, config, secretsSet }
 */
async function getDingtalkChannelConfig() {
  const p = getOpenClawJsonPath();
  let cfg = {};
  try {
    cfg = fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : {};
  } catch (err) {
    console.warn('[DingTalk] 读取本地配置失败:', err.message);
    cfg = {};
  }

  const ch = (cfg.channels || {})['dingtalk-connector'] || null;
  if (!ch) {
    return {
      ok: true,
      channelId: 'dingtalk-connector',
      configured: false,
      config: null,
      secretsSet: { clientId: false, clientSecret: false },
    };
  }

  const masked = Object.assign({}, ch);
  if (ch.clientId) masked.clientId = maskSecret(ch.clientId);
  if (ch.clientSecret) masked.clientSecret = maskSecret(ch.clientSecret);

  return {
    ok: true,
    channelId: 'dingtalk-connector',
    configured: true,
    config: masked,
    secretsSet: { clientId: !!ch.clientId, clientSecret: !!ch.clientSecret },
  };
}

/** 钉钉通道是否已配置过（决定启动时要不要补装插件） */
function isDingtalkChannelConfigured() {  try {
    const p = getOpenClawJsonPath();
    if (!fs.existsSync(p)) return false;
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    const ch = cfg && cfg.channels && cfg.channels['dingtalk-connector'];
    return !!ch;
  } catch (err) {
    console.warn('[DingTalk] 读取配置判断通道状态失败:', err.message);
    return false;
  }
}

/** 现场可改的插件来源：<userData>/dingtalk-plugin.json 里的 {"url": "..."} */
function dingtalkPluginConfigUrl() {
  try {
    const p = path.join(app.getPath('userData'), 'dingtalk-plugin.json');
    if (!fs.existsSync(p)) return '';
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    return String((cfg && cfg.url) || '').trim();
  } catch (err) {
    console.warn('[DingTalk] 读取 dingtalk-plugin.json 失败:', err.message);
    return '';
  }
}

/** 带重定向的下载，落到指定路径 */
function downloadToFile(url, destPath) {
  return new Promise((resolve, reject) => {
    const follow = (u, depth = 0) => {
      if (depth > 5) return reject(new Error('重定向次数过多'));
      const mod = u.startsWith('https') ? require('https') : require('http');
      mod.get(u, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          return follow(res.headers.location, depth + 1);
        }
        if (res.statusCode !== 200) {
          res.resume();
          return reject(new Error(`下载失败 HTTP ${res.statusCode}`));
        }
        const out = fs.createWriteStream(destPath);
        res.pipe(out);
        out.on('finish', () => out.close(resolve));
        out.on('error', reject);
      }).on('error', reject);
    };
    follow(url);
  });
}

/** 解压 tar.gz 到目标目录（Windows 10+ 自带 bsdtar） */
function extractTarGz(tarPath, destDir) {
  return new Promise((resolve, reject) => {
    const child = spawn('tar', ['-xzf', tarPath, '-C', destDir], {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    let err = '';
    child.stderr.on('data', d => { err += d.toString(); });
    child.on('error', reject);
    child.on('close', code => {
      if (code === 0) resolve();
      else reject(new Error(`解压失败(${code}): ${err.slice(0, 200)}`));
    });
  });
}

/**
 * 按需安装钉钉插件。
 *
 * 插件不随安装包分发（19MB / 2400+ 文件，绝大多数客户用不到），只有真正要用
 * 钉钉通道时才装。来源按顺序尝试，任一成功即止：
 *   1. 已经装在 ~/.openclaw/extensions/dingtalk-connector → 直接用
 *   2. 安装包内压缩兜底 resources/extensions/dingtalk-connector.tar.gz（打了才走这条）
 *   3. 环境变量 DINGTALK_PLUGIN_URL 指向的 tar.gz
 *   4. <userData>/dingtalk-plugin.json 里的 { "url": "..." }（现场运维可改，不用重新打包）
 * 全失败抛错，由调用方决定是否中断（绑定流程不中断，只提示）。
 */
async function ensureDingtalkPlugin() {
  const extensionsDir = getExtensionsPath();
  const target = path.join(extensionsDir, 'dingtalk-connector');
  const marker = path.join(target, 'dist', 'index.mjs');
  if (fs.existsSync(marker)) return true;
  // 也可能装在 npm/projects 下（插件页「安装」走的就是那条路），别当成没装
  if (findInstalledPlugin('@dingtalk-real-ai/dingtalk-connector', 'dingtalk-connector')) return true;

  const resourcesPath = process.resourcesPath || path.join(__dirname, '..', 'resources');
  const bundledTar = path.join(resourcesPath, 'extensions', 'dingtalk-connector.tar.gz');

  // 去重：同一个地址可能既来自环境变量又来自配置文件
  const seen = new Set();
  const sources = [];
  const push = (kind, value) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    sources.push({ kind, value });
  };
  if (fs.existsSync(bundledTar)) push('file', bundledTar);
  push('url', String(process.env.DINGTALK_PLUGIN_URL || '').trim());
  push('url', dingtalkPluginConfigUrl());

  if (sources.length === 0) {
    throw new Error(
      '钉钉插件未安装，且没有可用来源。可任选一种：设置环境变量 DINGTALK_PLUGIN_URL 指向 tar.gz；' +
      '在 ' + path.join(app.getPath('userData'), 'dingtalk-plugin.json') + ' 里写 {"url":"..."}；' +
      '或把插件解压到 ' + target
    );
  }

  fs.mkdirSync(extensionsDir, { recursive: true });
  let lastErr = null;

  for (const src of sources) {
    let tmpTar = null;
    try {
      let tarPath = src.value;
      if (src.kind === 'url') {
        console.log('[DingTalk] 下载插件:', src.value);
        tmpTar = path.join(app.getPath('temp'), `dingtalk-connector-${Date.now()}.tar.gz`);
        await downloadToFile(src.value, tmpTar);
        tarPath = tmpTar;
      }
      await extractTarGz(tarPath, extensionsDir);
      if (!fs.existsSync(marker)) throw new Error('解压后未找到 dist/index.mjs，压缩包结构不对');
      console.log('[DingTalk] 插件安装完成，来源:', src.kind === 'file' ? src.value : src.value);
      return true;
    } catch (err) {
      lastErr = err;
      console.error('[DingTalk] 插件安装失败:', src.value, err.message);
      // 半成品目录会让下次判定踩到 marker，直接清掉重来
      try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
    } finally {
      if (tmpTar) { try { fs.rmSync(tmpTar, { force: true }); } catch (_) {} }
    }
  }

  throw new Error('钉钉插件安装失败：' + (lastErr?.message || '未知错误'));
}

/* ---------------- 插件（按需下载安装）----------------
 * 插件不随安装包分发，用到时才从 npm 现装：
 *   openclaw plugins install <spec>
 * openclaw 自己解析依赖，并按 runtime 版本挑兼容版本（0.8.27 装不上会回落 0.8.25）。
 * 目录暂时写死在客户端，跑通后再挪到平台下发。
 * ---------------------------------------------- */

const CONNECTOR_CATALOG = [
  {
    id: 'dingtalk-connector',
    name: '钉钉',
    icon: 'dingtalk',
    desc: '把 AI 员工接进钉钉群和单聊，群里 @ 它就能干活。',
    spec: '@dingtalk-real-ai/dingtalk-connector',
    pkg: '@dingtalk-real-ai/dingtalk-connector',
    channel: 'dingtalk-connector',
    note: '装完去设置里扫码绑定机器人',
  },
  {
    id: 'openclaw-lark',
    name: '飞书',
    icon: 'feishu',
    desc: '接飞书群与单聊，成员 @ 机器人就能派活。',
    spec: '@larksuite/openclaw-lark',
    pkg: '@larksuite/openclaw-lark',
    channel: 'openclaw-lark',
    note: '装完在设置里填 App ID / App Secret',
  },
  {
    id: 'openclaw-weixin',
    name: '微信',
    icon: 'wechat',
    desc: '扫码登录微信助理，指令在微信里直接下发给 AI 员工。',
    spec: '@tencent-weixin/openclaw-weixin',
    pkg: '@tencent-weixin/openclaw-weixin',
    channel: 'openclaw-weixin',
    note: '装完在设置里扫码登录',
  },
];

/** 找到 OpenClaw 运行时目录（与 startGateway 同一套候选） */
function resolveOpenclawRoot() {
  const candidates = [
    path.join(process.resourcesPath || '', 'openclaw'),
    path.join(__dirname, '..', 'openclaw'),
    path.join(process.resourcesPath || '', 'app', 'openclaw'),
  ];
  for (const p of candidates) {
    if (p && fs.existsSync(path.join(p, 'openclaw.mjs'))) return p;
  }
  return null;
}

/** CLI 用的 node：优先能满足 openclaw 版本门槛的，最后才回退 */
function resolveCliNode() {
  const candidates = [
    path.join(process.resourcesPath || '', 'node24', 'node.exe'),
    path.join(__dirname, '..', 'node24', 'node.exe'),
    path.join(process.resourcesPath || '', 'runtime', 'win-x64', 'node.exe'),
    'D://Program Files\\nodejs\\node.exe',
  ];
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return resolveNodeBinary();
}

/** 判断某个 npm 包是否装好：extensions/ 与 npm/projects/ 两处都看 */
function findInstalledPlugin(pkgName, channelId) {
  const stateDir = getOpenClawConfigPath();
  const dirs = [path.join(getExtensionsPath(), channelId)];
  const projectsDir = path.join(stateDir, 'npm', 'projects');
  try {
    for (const slug of fs.readdirSync(projectsDir)) {
      dirs.push(path.join(projectsDir, slug, 'node_modules', ...pkgName.split('/')));
    }
  } catch (_) { /* 还没装过任何 npm 插件 */ }

  for (const dir of dirs) {
    const pj = path.join(dir, 'package.json');
    if (!fs.existsSync(pj)) continue;
    try {
      const d = JSON.parse(fs.readFileSync(pj, 'utf8'));
      if (d && d.name === pkgName) return { version: d.version || '', dir };
    } catch (_) { /* 半成品目录，跳过 */ }
  }
  return null;
}

/** openclaw CLI 会打 ASCII 边框和一堆无关 warning，进度里只留有用的行 */
function cleanCliLine(raw) {
  const line = String(raw || '').replace(/^[\s|]+/, '').replace(/[\s|]+$/, '').trim();
  if (!line) return '';
  if (/^[+\-=|.\s]+$/.test(line)) return '';
  if (/^Config warnings:?$/i.test(line)) return '';
  if (/pnpm workspace dependencies/i.test(line)) return '';
  if (/duckduckgo-plugin/i.test(line)) return '';
  return line;
}

/**
 * 断开通道：删掉本地配置里的整个 channels.<id>，凭证寄存在 channels-parked.json。
 *
 * 不走 config.patch：那是深合并，删不掉 key，写空字符串还会让配置校验失败
 * （clientId must be a non-empty string），最后热重载失败、旧长连接残留。
 * 直接改文件，网关监听文件变化自己重载，约 1 秒断开，不用重启进程。
 */
ipcMain.handle('channel-disconnect', async (_event, payload) => {
  const channelId = String((payload && payload.channelId) || '').trim();
  if (!channelId) return { ok: false, error: '缺少通道 id' };

  try {
    const cfgPath = getOpenClawJsonPath();
    if (!fs.existsSync(cfgPath)) return { ok: false, error: '配置文件不存在' };

    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const node = (cfg.channels || {})[channelId];
    if (!node) return { ok: true, already: true };

    // 凭证寄存到旁边，重新绑定时能直接恢复
    const parkedPath = path.join(getOpenClawConfigPath(), 'channels-parked.json');
    let parked = {};
    try {
      parked = fs.existsSync(parkedPath) ? (JSON.parse(fs.readFileSync(parkedPath, 'utf8')) || {}) : {};
    } catch (_) { parked = {}; }
    parked[channelId] = Object.assign({}, parked[channelId] || {}, node);
    fs.writeFileSync(parkedPath, JSON.stringify(parked, null, 2), 'utf8');

    delete cfg.channels[channelId];
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    console.log('[Channel] 已断开并移除通道:', channelId, '| 凭证已寄存');
    return { ok: true };
  } catch (err) {
    console.error('[Channel] 断开通道失败:', err.message);
    return { ok: false, error: err.message };
  }
});

/** registry 版本查询缓存：10 分钟内不重复请求，避免每次进页面都打网络 */
const CONNECTOR_VER_CACHE = new Map();

/**
 * 装过但没真的升上去的版本：插件与 runtime 版本强绑定，
 * 比如 latest 是 0.8.27 但本机 openclaw 只兼容 0.8.25，
 * 装完仍是 0.8.25。记下来，别再反复提示「可更新」。
 */
const CONNECTOR_UNUSABLE = new Map();

async function fetchLatestVersion(pkgName) {
  const hit = CONNECTOR_VER_CACHE.get(pkgName);
  if (hit && Date.now() - hit.at < 10 * 60 * 1000) return hit.latest;

  let latest = '';
  try {
    const axios = require('axios');
    const url = 'https://registry.npmmirror.com/' + pkgName.replace('/', '%2F');
    const res = await axios.get(url, { timeout: 5000 });
    latest = (res.data && res.data['dist-tags'] && res.data['dist-tags'].latest) || '';
  } catch (err) {
    console.warn('[Connector] 查询最新版本失败:', pkgName, err.message);
  }
  CONNECTOR_VER_CACHE.set(pkgName, { at: Date.now(), latest });
  return latest;
}

// IPC: 清掉版本缓存，强制重新查 registry
ipcMain.handle('connectors:refresh', async () => {
  CONNECTOR_VER_CACHE.clear();
  CONNECTOR_UNUSABLE.clear();
  return { ok: true };
});

ipcMain.handle('connectors:list', async () => {
  const items = await Promise.all(CONNECTOR_CATALOG.map(async (c) => {
    const hit = findInstalledPlugin(c.pkg, c.channel);
    const installed = !!hit;
    const version = hit ? hit.version : '';
    let latest = '';
    if (installed) latest = await fetchLatestVersion(c.pkg);
    return {
      id: c.id,
      name: c.name,
      icon: c.icon || '',
      desc: c.desc,
      note: c.note,
      installed,
      version,
      latest,
      hasUpdate: !!(installed && latest && latest !== version && CONNECTOR_UNUSABLE.get(c.pkg) !== latest),
    };
  }));
  return { ok: true, items };
});

ipcMain.handle('connectors:install', async (event, id) => {
  const item = CONNECTOR_CATALOG.find((c) => c.id === id);
  if (!item) return { ok: false, error: '未知插件' };

  const root = resolveOpenclawRoot();
  if (!root) return { ok: false, error: '找不到 OpenClaw 运行时' };

  const nodeBin = resolveCliNode();
  const send = (line) => {
    try { event.sender.send('connector:progress', { id, line }); } catch (_) { /* 窗口已关 */ }
  };

  send('正在从 npm 下载，首次安装约 2-3 分钟…');
  let out = '';
  const result = await new Promise((resolve) => {
    const child = spawn(nodeBin, [path.join(root, 'openclaw.mjs'), 'plugins', 'install', item.spec], {
      cwd: root,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
    });
    const onData = (buf) => {
      const text = String(buf);
      out += text;
      text.split(/\r?\n/).forEach((raw) => {
        const line = cleanCliLine(raw);
        if (line) send(line);
      });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => resolve({ code: -1, err }));
    child.on('exit', (code) => resolve({ code }));
    // 卡住时兜底，别让界面永远停在安装中
    setTimeout(() => { try { child.kill(); } catch (_) { /* ignore */ } }, 10 * 60 * 1000);
  });

  const hit = findInstalledPlugin(item.pkg, item.channel);
  if (!hit) {
    console.error('[Connector] 安装失败，输出尾部:', out.slice(-2000));
    return { ok: false, error: (result.err && result.err.message) || '安装失败，没找到装好的插件' };
  }
  console.log('[Connector] 安装完成:', item.pkg, hit.version);

  // 装完还不是 latest，说明这个版本跟当前 runtime 不兼容，别再提示更新
  const wanted = CONNECTOR_VER_CACHE.get(item.pkg);
  const latest = wanted ? wanted.latest : '';
  if (latest && hit.version !== latest) {
    CONNECTOR_UNUSABLE.set(item.pkg, latest);
    console.log('[Connector] 该版本与本机不兼容，已忽略更新提示:', item.pkg, latest);
  }

  // 卸载时会把通道配置寄存在 channels-parked.json，装回来就恢复，省得重新扫码
  try {
    const parkedPath = path.join(getOpenClawConfigPath(), 'channels-parked.json');
    if (fs.existsSync(parkedPath)) {
      const parked = JSON.parse(fs.readFileSync(parkedPath, 'utf8')) || {};
      const saved = parked[item.channel];
      if (saved) {
        const cfgPath = getOpenClawJsonPath();
        const cfg = fs.existsSync(cfgPath) ? JSON.parse(fs.readFileSync(cfgPath, 'utf8')) : {};
        if (!cfg.channels) cfg.channels = {};
        if (!cfg.channels[item.channel]) {
          cfg.channels[item.channel] = saved;
          fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
          send('已恢复之前的通道配置');
          console.log('[Connector] 已恢复通道配置:', item.channel);
        }
      }
    }
  } catch (err) {
    console.warn('[Connector] 恢复通道配置失败:', err.message);
  }

  // 新插件要网关重启才会加载，但什么时候重启交给界面问用户
  return { ok: true, version: hit.version, restartRequired: true };
});

ipcMain.handle('connectors:uninstall', async (event, id) => {
  const item = CONNECTOR_CATALOG.find((c) => c.id === id);
  if (!item) return { ok: false, error: '未知插件' };

  const root = resolveOpenclawRoot();
  if (!root) return { ok: false, error: '找不到 OpenClaw 运行时' };

  const nodeBin = resolveCliNode();
  const send = (line) => {
    try { event.sender.send('connector:progress', { id, line }); } catch (_) { /* 窗口已关 */ }
  };

  send('正在卸载…');
  let out = '';
  await new Promise((resolve) => {
    const child = spawn(nodeBin, [path.join(root, 'openclaw.mjs'), 'plugins', 'uninstall', item.id, '--force'], {
      cwd: root,
      env: { ...process.env, NO_COLOR: '1' },
      windowsHide: true,
    });
    const onData = (buf) => {
      const text = String(buf);
      out += text;
      text.split(/\r?\n/).forEach((raw) => {
        const line = cleanCliLine(raw);
        if (line) send(line);
      });
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', () => resolve({ code: -1 }));
    child.on('exit', (code) => resolve({ code }));
    setTimeout(() => { try { child.kill(); } catch (_) { /* ignore */ } }, 5 * 60 * 1000);
  });

  // CLI 只认它自己装的那套；extensions/ 下手放的它管不到，这里补一刀
  let hit = findInstalledPlugin(item.pkg, item.channel);
  const extRoot = path.resolve(getExtensionsPath()) + path.sep;
  if (hit && path.resolve(hit.dir).startsWith(extRoot) && path.basename(hit.dir) === item.channel) {
    send('清理 extensions 目录…');
    try {
      fs.rmSync(hit.dir, { recursive: true, force: true });
    } catch (err) {
      console.warn('[Connector] 删除插件目录失败:', err.message);
    }
    hit = findInstalledPlugin(item.pkg, item.channel);
  }

  if (hit) {
    console.error('[Connector] 卸载后仍存在:', hit.dir, out.slice(-800));
    return { ok: false, error: '卸载后仍能找到插件文件：' + hit.dir };
  }

  // 插件没了，本地 channel 必须一起摘掉，否则网关启动校验会报 unknown channel id
  try {
    const cfgPath = getOpenClawJsonPath();
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      if (cfg.channels && cfg.channels[item.channel]) {
        // 凭证寄存在旁边，装回来能直接恢复，不用重新扫码
        const parkedPath = path.join(getOpenClawConfigPath(), 'channels-parked.json');
        let parked = {};
        try {
          parked = fs.existsSync(parkedPath) ? (JSON.parse(fs.readFileSync(parkedPath, 'utf8')) || {}) : {};
        } catch (_) { parked = {}; }
        parked[item.channel] = cfg.channels[item.channel];
        fs.writeFileSync(parkedPath, JSON.stringify(parked, null, 2), 'utf8');
        delete cfg.channels[item.channel];
        fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
        send('已移除本地通道配置（凭证已寄存）');
      }
    }
  } catch (err) {
    console.warn('[Connector] 清理本地通道配置失败:', err.message);
  }

  console.log('[Connector] 已卸载:', item.id);
  return { ok: true, restartRequired: true };
});

/** 现场可改的飞书插件来源：<userData>/feishu-plugin.json 里的 {"url": "..."} */
function feishuPluginConfigUrl() {
  try {
    const p = path.join(app.getPath('userData'), 'feishu-plugin.json');
    if (!fs.existsSync(p)) return '';
    const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
    return String((cfg && cfg.url) || '').trim();
  } catch (err) {
    console.warn('[Feishu] 读取 feishu-plugin.json 失败:', err.message);
    return '';
  }
}

function isFeishuPluginInstalled() {
  return fs.existsSync(path.join(getExtensionsPath(), 'openclaw-lark', 'index.js'));
}

/**
 * 飞书渠道插件按需安装（不随安装包分发）：
 * 用户第一次用到飞书时从平台下载 tar.gz，解压到 ~/.openclaw/extensions。
 * 来源优先级：FEISHU_PLUGIN_URL → feishu-plugin.json → <mainUrl>/plugins/openclaw-lark.tar.gz
 */
async function ensureFeishuPlugin() {
  const extensionsDir = getExtensionsPath();
  const target = path.join(extensionsDir, 'openclaw-lark');
  const marker = path.join(target, 'index.js');
  if (fs.existsSync(marker)) return true;

  const seen = new Set();
  const sources = [];
  const push = (kind, value) => {
    const v = String(value || '').trim();
    if (!v || seen.has(v)) return;
    seen.add(v);
    sources.push({ kind, value: v });
  };
  push('url', process.env.FEISHU_PLUGIN_URL || '');
  push('url', feishuPluginConfigUrl());
  const pt = readPersistentToken();
  const mainUrl = String((pt && pt.mainUrl) || '').replace(/\/+$/, '');
  if (mainUrl) push('url', `${mainUrl}/plugins/openclaw-lark.tar.gz`);

  if (!sources.length) {
    throw new Error('没有可用的飞书插件下载地址：请激活客户端，或配置 FEISHU_PLUGIN_URL');
  }

  fs.mkdirSync(extensionsDir, { recursive: true });
  let lastErr = null;
  for (const src of sources) {
    let tmpTar = null;
    try {
      console.log('[Feishu] 下载插件:', src.value);
      tmpTar = path.join(app.getPath('temp'), `openclaw-lark-${Date.now()}.tar.gz`);
      await downloadToFile(src.value, tmpTar);
      await extractTarGz(tmpTar, extensionsDir);
      if (!fs.existsSync(marker)) throw new Error('解压后未找到 openclaw-lark/index.js，压缩包结构不对');
      console.log('[Feishu] 插件安装完成');
      return true;
    } catch (err) {
      lastErr = err;
      console.error('[Feishu] 插件安装失败:', src.value, err.message);
      try { fs.rmSync(target, { recursive: true, force: true }); } catch (_) {}
    } finally {
      if (tmpTar) { try { fs.rmSync(tmpTar, { force: true }); } catch (_) {} }
    }
  }
  throw new Error('飞书插件安装失败：' + (lastErr?.message || '未知错误'));
}

ipcMain.handle('feishu-plugin-status', async () => {
  return { ok: true, installed: isFeishuPluginInstalled() };
});

ipcMain.handle('ensure-feishu-plugin', async () => {
  try {
    await ensureFeishuPlugin();
    return { ok: true, installed: true };
  } catch (error) {
    return { ok: false, installed: false, error: error.message };
  }
});

/**
 * 连接前先验一把钉钉凭据：拿 accessToken 能拿到才算配对成功。
 * 只做校验，不落盘，配置由渲染层在成功后写入。
 */
/**
 * 读取「荐智平台」上该员工已安装的技能。
 * 走 /api/cw/skills，用 CoWorker 的 jw_ token，和网关连平台同一套凭证。
 */
ipcMain.handle('fetch-cw-skills', async () => {
  const axios = require('axios');
  const tk = readPersistentToken();
  if (!tk || !tk.token || !tk.mainUrl) {
    return { ok: false, error: '尚未激活，读不到平台技能' };
  }
  try {
    const base = String(tk.mainUrl).replace(/\/+$/, '');
    const res = await axios.get(base + '/api/cw/skills', {
      headers: { Authorization: 'Bearer ' + tk.token },
      timeout: 12000,
    });
    const list = (res.data && res.data.skills) || [];
    console.log('[Skills] 平台技能数:', list.length);
    return { ok: true, skills: list };
  } catch (error) {
    const body = error.response && error.response.data;
    const msg = (body && (body.message || body.error)) || error.message;
    console.warn('[Skills] 读取平台技能失败:', msg);
    return { ok: false, error: msg };
  }
});

ipcMain.handle('test-dingtalk-auth', async (_event, payload) => {
  const axios = require('axios');
  const appKey = String((payload && payload.clientId) || '').trim();
  const appSecret = String((payload && payload.clientSecret) || '').trim();
  if (!appKey || !appSecret) {
    return { ok: false, error: '请填写 App Key 和 App Secret' };
  }
  try {
    const res = await axios.post('https://api.dingtalk.com/v1.0/oauth2/accessToken', {
      appKey,
      appSecret,
    }, { timeout: 10000 });
    if (res.data && res.data.accessToken) {
      console.log('[DingTalk] 凭据校验通过');
      return { ok: true };
    }
    return { ok: false, error: '钉钉没有返回 accessToken' };
  } catch (error) {
    const body = error.response && error.response.data;
    const msg = body
      ? (body.message || body.code || JSON.stringify(body))
      : (error.code === 'ENOTFOUND' || error.code === 'ECONNREFUSED'
        ? '无法连接钉钉开放平台，请检查网络'
        : error.message);
    console.warn('[DingTalk] 凭据校验失败:', msg);
    return { ok: false, error: msg };
  }
});

/** init → begin → 推送二维码，轮询在后台继续 */

async function startDingtalkLogin() {
  if (dingtalkLoginSession) {
    throw new Error('已有钉钉授权流程进行中，请先取消');
  }

  const controller = new AbortController();
  const session = { cancelled: false, controller };
  dingtalkLoginSession = session;

  try {
    const initData = assertDingtalkOk(
      await dingtalkRegistrationPost(
        '/app/registration/init',
        { source: DINGTALK_REGISTRATION_SOURCE },
        controller.signal,
      ),
      'init',
    );
    const nonce = String(initData.nonce || '').trim();
    if (!nonce) throw new Error('[init] missing nonce');

    const beginData = assertDingtalkOk(
      await dingtalkRegistrationPost('/app/registration/begin', { nonce }, controller.signal),
      'begin',
    );
    const deviceCode = String(beginData.device_code || '').trim();
    const verificationUriComplete = String(beginData.verification_uri_complete || '').trim();
    if (!deviceCode) throw new Error('[begin] missing device_code');
    if (!verificationUriComplete) throw new Error('[begin] missing verification_uri_complete');

    const intervalSeconds = Number(beginData.interval) > 0 ? Number(beginData.interval) : 3;
    const expiresInSeconds = Number(beginData.expires_in) > 0 ? Number(beginData.expires_in) : 7200;
    const timeoutSeconds = Math.min(expiresInSeconds, DINGTALK_LOGIN_MAX_SECONDS);

    console.log(
      `[DingTalk Login] 二维码已生成 interval=${intervalSeconds}s timeout=${timeoutSeconds}s`,
    );
    sendToRenderer('dingtalk-login-qrcode', { url: verificationUriComplete });

    // 后台轮询，不阻塞 invoke 返回（用户可能扫很久）
    pollDingtalkUntilDone(session, deviceCode, intervalSeconds, timeoutSeconds).catch(() => {});

    return { qrUrl: verificationUriComplete };
  } catch (error) {
    if (dingtalkLoginSession === session) dingtalkLoginSession = null;
    throw error;
  }
}

async function pollDingtalkUntilDone(session, deviceCode, intervalSeconds, timeoutSeconds) {
  const deadline = Date.now() + timeoutSeconds * 1000;
  const intervalMs = Math.max(1, intervalSeconds) * 1000;
  let consecutiveErrors = 0;

  try {
    while (!session.cancelled && Date.now() < deadline) {
      await delay(intervalMs);
      if (session.cancelled) return;

      let pollData;
      try {
        pollData = assertDingtalkOk(
          await dingtalkRegistrationPost(
            '/app/registration/poll',
            { device_code: deviceCode },
            session.controller.signal,
          ),
          'poll',
        );
        consecutiveErrors = 0;
      } catch (error) {
        if (session.cancelled) return;
        consecutiveErrors += 1;
        console.warn(`[DingTalk Login] poll 失败(${consecutiveErrors}/3):`, error.message);
        if (consecutiveErrors >= 3) {
          sendToRenderer('dingtalk-login-error', {
            error: `轮询授权状态失败：${error.message}`,
          });
          return;
        }
        continue;
      }

      const status = String(pollData.status || '').trim().toUpperCase();

      if (!status || status === 'WAITING') continue;

      if (status === 'SUCCESS') {
        const clientId = String(pollData.client_id || '').trim();
        const clientSecret = String(pollData.client_secret || '').trim();
        if (!clientId || !clientSecret) {
          sendToRenderer('dingtalk-login-error', {
            error: '授权成功但未返回应用凭证，请重新绑定',
          });
          return;
        }
        await completeDingtalkBinding({ clientId, clientSecret });
        return;
      }

      // FAIL / EXPIRED / 其它：立即失败，不进重试窗口
      const reason = String(pollData.fail_reason || '').trim();
      const message = status === 'EXPIRED'
        ? '授权二维码已过期，请重新生成'
        : status === 'FAIL'
          ? (reason || '授权失败，请在钉钉中确认后重试')
          : (reason || `未知的授权状态：${status}`);
      sendToRenderer('dingtalk-login-error', { error: message });
      return;
    }

    if (!session.cancelled) {
      sendToRenderer('dingtalk-login-error', { error: '授权超时，请重新发起绑定' });
    }
  } catch (error) {
    if (!session.cancelled) {
      console.error('[DingTalk Login] 轮询异常:', error.message);
      sendToRenderer('dingtalk-login-error', { error: error.message });
    }
  } finally {
    if (dingtalkLoginSession === session) dingtalkLoginSession = null;
  }
}

/** 扫码成功后：先落平台，成功才通知界面并重启 gateway */
async function completeDingtalkBinding({ clientId, clientSecret }) {
  try {
    // 插件缺失不该挡住绑定：凭据已经拿到，通道配置先落库，插件可以在下次启动继续补装。
    let pluginError = null;
    try {
      await ensureDingtalkPlugin();
    } catch (pluginErr) {
      pluginError = pluginErr.message;
      console.warn('[DingTalk Login] 插件安装未完成，绑定继续:', pluginErr.message);
    }

    const result = await putDingtalkChannelConfig({
      enabled: true,
      clientId,
      clientSecret,
      requireMention: true,
      groupReplyMode: 'markdown',
    });
    console.log('[DingTalk Login] 平台已保存钉钉通道配置 version=', result.version);
    sendToRenderer('dingtalk-login-success', {
      version: result.version || null,
      pluginReady: !pluginError,
      pluginError,
    });
    try {
      await restartGatewayInternal();
    } catch (restartError) {
      console.error('[DingTalk Login] Gateway 重启失败:', restartError.message);
    }
  } catch (error) {
    console.error('[DingTalk Login] 平台保存失败:', error.message);
    sendToRenderer('dingtalk-login-error', { error: error.message });
  }
}

ipcMain.handle('dingtalk-login', async () => {
  try {
    const result = await startDingtalkLogin();
    return { success: true, qrUrl: result.qrUrl };
  } catch (error) {
    console.error('[DingTalk Login] 启动失败:', error.message);
    return { success: false, error: error.message };
  }
});

/** 终止当前扫码会话（取消 / 转手动填写时复用） */
function cancelDingtalkSession() {
  const session = dingtalkLoginSession;
  dingtalkLoginSession = null;
  if (!session) return false;

  session.cancelled = true;
  try { session.controller.abort(); } catch { /* 忽略 */ }
  return true;
}

ipcMain.handle('dingtalk-login-cancel', async () => {
  if (!cancelDingtalkSession()) return { success: true };
  console.log('[DingTalk Login] 用户取消授权');
  return { success: true };
});

// 手动填 AppKey/AppSecret 的兜底路径
ipcMain.handle('dingtalk-save-manual', async (event, { clientId, clientSecret } = {}) => {
  const id = String(clientId || '').trim();
  const secret = String(clientSecret || '').trim();
  if (!id || !secret) {
    return { success: false, error: '请填写 Client ID 和 Client Secret' };
  }

  // 手填优先：停掉还在跑的扫码会话，避免它稍后把结果覆盖回来
  cancelDingtalkSession();

  try {
    const result = await putDingtalkChannelConfig({
      enabled: true,
      clientId: id,
      clientSecret: secret,
      requireMention: true,
      groupReplyMode: 'markdown',
    });
    await restartGatewayInternal();
    return { success: true, version: result.version || null };
  } catch (error) {
    console.error('[DingTalk] 手动保存失败:', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('dingtalk-unbind', async () => {
  try {
    const result = await putDingtalkChannelConfig({ enabled: false });
    await restartGatewayInternal();
    return { success: true, version: result.version || null };
  } catch (error) {
    console.error('[DingTalk] 解绑失败:', error.message);
    return { success: false, error: error.message };
  }
});

// IPC: 读取已绑定的钉钉通道配置（脱敏）
ipcMain.handle('dingtalk-config-get', async () => {
  try {
    const data = await getDingtalkChannelConfig();
    return { success: true, ...data };
  } catch (error) {
    console.error('[DingTalk] 读取通道配置失败:', error.message);
    return { success: false, error: error.message };
  }
});

// IPC: 获取当前 Gateway token（用于 Control UI 自动认证）
// 返回本次启动生成的 Gateway 认证 token
ipcMain.handle('get-gateway-token', async () => {
  const persistentToken = readPersistentToken();
  console.log(`[Gateway Token] get-gateway-token invoked, currentGatewayToken exists=${!!currentGatewayToken}, length=${currentGatewayToken?.length || 0}`);
  return {
    token: currentGatewayToken || null,
    coworkerId: persistentToken?.coworkerId || null,
  };
});

// IPC: 窗口外观跟随客户端的主题选择（影响 Windows 原生标题栏 / 系统控件配色）
ipcMain.handle('set-native-theme', async (_event, payload) => {
  const mode = typeof payload === 'string' ? payload : (payload && payload.mode) || 'system';
  try {
    nativeTheme.themeSource = mode === 'dark' ? 'dark' : mode === 'light' ? 'light' : 'system';
    const wantsDark = typeof payload === 'object' && payload && typeof payload.dark === 'boolean'
      ? payload.dark
      : nativeTheme.shouldUseDarkColors;
    const colors = wantsDark ? THEME_COLORS.dark : THEME_COLORS.light;
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setTitleBarOverlay({ color: colors.bar, symbolColor: colors.symbol, height: 34 });
    }
    return { ok: true, themeSource: nativeTheme.themeSource, dark: wantsDark };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});


// IPC: 导出控制台真实 DOM，供我们改原生 UI 时对结构（一次性诊断）
ipcMain.handle('write-console-dom', async (_event, payload) => {
  try {
    const dir = app.getPath('userData');
    const map = { settings: 'console-settings.html', metrics: 'console-metrics.json' };
    const file = path.join(dir, (payload && map[payload.name]) || 'console-shell.html');
    fs.writeFileSync(file, String((payload && payload.html) || ''), 'utf8');
    console.log('[DOM Dump]', file, (payload && payload.size) || 0);
    return { ok: true, file };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});


// IPC: 初始化判定的唯一入口
ipcMain.handle('get-init-state', async (_event, opts) => {
  return resolveInitState(opts);
});

// IPC: 手动补记微信绑定状态
ipcMain.handle('set-wechat-state', async (event, { bound }) => {
  await recordWechatState(!!bound);
  return { success: true };
});

/** 重启 Gateway（诊断页重试、通道配置变更后复用） */
async function restartGatewayInternal() {
  console.log('[Gateway] 收到重启请求');
  stopGateway();
  await delay(500);
  startGateway();

  // 设置窗口依赖网关数据，重启期间留着只会显示过期状态，直接关掉
  try {
    if (settingsWindow && !settingsWindow.isDestroyed()) {
      settingsWindow.close();
      settingsWindow = null;
      console.log('[Gateway] 已关闭设置窗口');
    }
  } catch (err) {
    console.warn('[Gateway] 关闭设置窗口失败:', err.message);
  }

  // 重启后整窗重载：跟退出重进一个效果，避免页面残留旧状态
  setTimeout(() => {
    if (mainWindow && !mainWindow.isDestroyed()) {
      try {
        mainWindow.webContents.reload();
        console.log('[Gateway] 窗口已重新加载');
      } catch (err) {
        console.warn('[Gateway] 窗口重载失败:', err.message);
      }
    }
  }, 800);
}

// IPC: 重启 Gateway（诊断页重试）
// IPC: 主窗口切到某个菜单页（设置窗口引导用户去装插件时用）
ipcMain.handle('open-main-view', async (_event, view) => {
  try {
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.show();
      mainWindow.focus();
      mainWindow.webContents.send('nav-to-view', String(view || 'plugins'));
      return { ok: true };
    }
    return { ok: false, error: '主窗口不可用' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('restart-gateway', async () => {
  await restartGatewayInternal();
  return { success: true };
});

// IPC: 导出日志到用户选择的位置（renderer 可传入自己的内存日志）
ipcMain.handle('export-logs', async (event, rendererLogs = []) => {
  try {
    const { dialog } = require('electron');
    const result = await dialog.showSaveDialog({
      defaultPath: `jzai-logs-${new Date().toISOString().slice(0, 10)}.txt`,
      filters: [{ name: '日志文件', extensions: ['txt', 'log'] }],
      title: '导出诊断日志',
    });
    if (result.canceled) return { success: false, error: '用户取消' };

    // 收集相关文件
    const lines = [];
    lines.push(`=== JZAI 诊断日志导出 ${new Date().toISOString()} ===`);
    lines.push(`electron=${process.versions.electron} node=${process.versions.node} platform=${process.platform} arch=${process.arch}`);
    lines.push(`LOG_FILE: ${LOG_FILE}`);

    if (Array.isArray(rendererLogs) && rendererLogs.length > 0) {
      lines.push('\n=== 渲染进程日志（UI）===');
      for (const log of rendererLogs) {
        const ts = log.timestamp || '';
        const type = log.type || 'info';
        lines.push(`[${type.toUpperCase()}] ${ts} ${log.message || ''}`);
      }
    }

    if (fs.existsSync(LOG_FILE)) {
      lines.push('\n=== 主进程日志 ===');
      lines.push(fs.readFileSync(LOG_FILE, 'utf-8'));
    } else {
      lines.push('\n[无主进程日志文件]');
    }

    // 收集配置文件快照（脱敏）
    try {
      const cfgPath = getOpenClawJsonPath();
      if (fs.existsSync(cfgPath)) {
        const raw = fs.readFileSync(cfgPath, 'utf-8');
        const cfg = JSON.parse(raw);
        const masked = JSON.parse(JSON.stringify(cfg));
        const mask = (obj) => {
          if (!obj || typeof obj !== 'object') return;
          for (const k of Object.keys(obj)) {
            if ((k === 'apiKey' || k === 'token') && typeof obj[k] === 'string') {
              obj[k] = obj[k].slice(0, 8) + '***';
            } else if (typeof obj[k] === 'object') {
              mask(obj[k]);
            }
          }
        };
        mask(masked);
        lines.push('\n=== openclaw.json 快照（脱敏）===');
        lines.push(JSON.stringify(masked, null, 2));
      } else {
        lines.push('\n[openclaw.json 不存在]');
      }
    } catch (e) {
      lines.push('\n[openclaw.json 读取失败: ' + e.message + ']');
    }

    // 收集持久化 token 快照（脱敏）
    try {
      const tkPath = getPersistentTokenPath();
      if (fs.existsSync(tkPath)) {
        const raw = fs.readFileSync(tkPath, 'utf-8');
        const tk = JSON.parse(raw);
        if (tk.token) tk.token = tk.token.slice(0, 8) + '***';
        lines.push('\n=== jianzhi-token.json 快照（脱敏）===');
        lines.push(JSON.stringify(tk, null, 2));
      } else {
        lines.push('\n[jianzhi-token.json 不存在]');
      }
    } catch (e) {
      lines.push('\n[jianzhi-token.json 读取失败: ' + e.message + ']');
    }

    // 收集 bridge 插件版本信息
    try {
      const resourcesPath = process.resourcesPath || path.join(__dirname, '..', 'resources');
      const pluginJsPath = path.join(resourcesPath, 'extensions', 'jianzhi-bridge', 'plugin.js');
      const extPluginJsPath = path.join(getExtensionsPath(), 'jianzhi-bridge', 'plugin.js');
      lines.push('\n=== jianzhi-bridge 插件 ===');
      lines.push(`bundled plugin.js exists=${fs.existsSync(pluginJsPath)}`);
      if (fs.existsSync(pluginJsPath)) {
        const s = fs.statSync(pluginJsPath);
        lines.push(`bundled plugin.js size=${s.size} mtime=${s.mtime.toISOString()}`);
      }
      lines.push(`installed plugin.js exists=${fs.existsSync(extPluginJsPath)}`);
      if (fs.existsSync(extPluginJsPath)) {
        const s = fs.statSync(extPluginJsPath);
        lines.push(`installed plugin.js size=${s.size} mtime=${s.mtime.toISOString()}`);
      }
    } catch (e) {
      lines.push('\n[插件信息读取失败: ' + e.message + ']');
    }

    fs.writeFileSync(result.filePath, lines.join('\n'), 'utf-8');
    console.log('[Logs] 已导出到:', result.filePath);
    return { success: true, path: result.filePath };
  } catch (error) {
    console.error('[Logs] 导出失败:', error);
    return { success: false, error: error.message };
  }
});

// IPC: 选择工作目录（Windows原生对话框）
// IPC: 修改 AI 员工工作目录（改 openclaw.json，改前备份）
ipcMain.handle('set-workspace', async (_event, payload) => {
  try {
    const dir = payload && payload.dir;
    if (!dir) return { ok: false, error: '缺少目录' };
    const cfgPath = getOpenClawJsonPath();
    const backup = `${cfgPath}.bak-workdir-${Date.now()}`;
    fs.copyFileSync(cfgPath, backup);
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.agents = cfg.agents || {};
    cfg.agents.defaults = cfg.agents.defaults || {};
    cfg.agents.defaults.workspace = dir;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    console.log('[Workspace] 已更新:', dir, '备份:', path.basename(backup));
    return { ok: true, backup: path.basename(backup) };
  } catch (error) {
    return { ok: false, error: error.message };
  }
});

/**
 * 设置窗口：独立 BrowserWindow，不再作为主窗口里的弹窗。
 * 单例复用；重复打开只做聚焦并切面板，避免开出一堆窗口。
 */
let settingsWindow = null;

function openSettingsWindow(panel) {
  const target = String(panel || 'general').replace(/[^a-z-]/g, '') || 'general';

  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.show();
    settingsWindow.focus();
    if (settingsWindow.webContents) {
      settingsWindow.webContents.send('settings-select-panel', target);
    }
    return { ok: true, reused: true };
  }

  settingsWindow = new BrowserWindow({
    width: 880,
    height: 640,
    minWidth: 760,
    minHeight: 560,
    title: '设置 · 荐智 CoWorker',
    icon: path.join(__dirname, 'assets', 'icon.png'),
    autoHideMenuBar: true,
    backgroundColor: '#F7F7F5',
    show: false,
    // 和主窗口一致：去掉系统标题栏（否则 Windows 会按强调色把标题栏染成紫色），
    // 改用自绘顶栏 + 窗口控件覆盖层
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: THEME_COLORS.light.bar, symbolColor: THEME_COLORS.light.symbol, height: 34 },
    webPreferences: {
      nodeIntegration: true,
      contextIsolation: false,
      webviewTag: false,
    },
  });

  settingsWindow.once('ready-to-show', () => {
    if (!settingsWindow || settingsWindow.isDestroyed()) return;
    const colors = nativeTheme.shouldUseDarkColors ? THEME_COLORS.dark : THEME_COLORS.light;
    try {
      settingsWindow.setTitleBarOverlay({ color: colors.bar, symbolColor: colors.symbol, height: 34 });
    } catch (e) { /* 旧版本没有该 API 时忽略 */ }
    settingsWindow.show();
  });

  settingsWindow.on('closed', () => {
    settingsWindow = null;
  });

  loadRendererPage(settingsWindow, path.join(__dirname, 'renderer', 'settings.html'), { hash: target });
  return { ok: true };
}

ipcMain.handle('open-settings-window', (_event, payload) => {
  try {
    return openSettingsWindow(payload && payload.panel);
  } catch (error) {
    console.error('[Settings] 打开失败:', error);
    return { ok: false, error: error.message };
  }
});

// 设置窗口把状态变更回传给主窗口（主题/字号/偏好/菜单）
// 设置窗口自己的深浅色状态回传：窗口控件覆盖层的颜色要跟着它走
ipcMain.handle('settings-window-theme', (_event, payload) => {
  if (!settingsWindow || settingsWindow.isDestroyed()) return { ok: false };
  const colors = (payload && payload.dark) ? THEME_COLORS.dark : THEME_COLORS.light;
  try {
    settingsWindow.setTitleBarOverlay({ color: colors.bar, symbolColor: colors.symbol, height: 34 });
  } catch (e) { /* ignore */ }
  return { ok: true };
});

ipcMain.handle('settings-changed', (_event, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('settings-changed', payload || {});
  }
  return { ok: true };
});

// 设置窗口请求主窗口做某个动作（打开渠道绑定、日志、控制台）
ipcMain.handle('settings-open-channel', (_event, payload) => {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('settings-open-channel', payload || {});
  }
  return { ok: true };
});

// IPC: 读 OpenClaw 运行时版本（设置中心「关于」用）
ipcMain.handle('runtime-version', async () => {
  try {
    const pkgPath = path.join(__dirname, '..', 'openclaw', 'package.json');
    const info = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
    return { ok: true, version: info.version || '' };
  } catch (error) {
    return { ok: false, version: '', error: error.message };
  }
});

ipcMain.handle('select-workdir', async () => {
  try {
    const { dialog } = require('electron');
    const result = await dialog.showOpenDialog({
      properties: ['openDirectory'],
      title: '选择工作目录',
      buttonLabel: '选择此目录',
      message: '选择AI员工将用于读写文件的工作目录',
    });

    if (result.canceled || result.filePaths.length === 0) {
      return { success: false, error: '用户取消选择' };
    }

    const selectedPath = result.filePaths[0];

    // 验证路径：确保目录存在且可写
    try {
      const testFilePath = path.join(selectedPath, '.jzai-write-test');
      fs.writeFileSync(testFilePath, 'test');
      fs.unlinkSync(testFilePath);
    } catch (err) {
      return { success: false, error: `目录不可写: ${err.message}` };
    }

    console.log('[select-workdir] 用户选择目录:', selectedPath);
    return { success: true, path: selectedPath };
  } catch (err) {
    console.error('[select-workdir] 错误:', err);
    return { success: false, error: err.message };
  }
});

// ===== 应用生命周期 =====

/**
 * 监听本地会话 transcript：控制台发完消息就落盘，
 * 这里立刻通知渲染层刷新侧栏，不用等轮询。
 */
let sessionWatchTimer = null;
function watchSessionTranscripts() {
  try {
    const dir = path.join(app.getPath('home'), '.openclaw', 'agents', 'main', 'sessions');
    if (!fs.existsSync(dir)) return;
    fs.watch(dir, (_event, filename) => {
      const name = String(filename || '');
      if (!name.endsWith('.jsonl') && name !== 'sessions.json') return;
      if (sessionWatchTimer) clearTimeout(sessionWatchTimer);
      // transcript 是流式写入，每个 chunk 都会触发事件；300ms 合并一次够用
      sessionWatchTimer = setTimeout(() => {
        BrowserWindow.getAllWindows().forEach((w) => {
          try { w.webContents.send('sessions-changed'); } catch (e) { /* 窗口已关 */ }
        });
      }, 300);
    });
    console.log('[Sessions] 已监听会话目录:', dir);
  } catch (error) {
    console.warn('[Sessions] 监听会话目录失败:', error.message);
  }
}

app.whenReady().then(() => {
  perfMetrics.mark('when-ready');
  console.log('[main] whenReady fired');
  perfMetrics.measure('startup-to-ready', 'app-start', 'when-ready');
  cleanupStaleCredentials();

  // 控制台产物补丁：升级后自动补回
  applyConsolePatches();

  // 应用用户偏好：开机自启 / 防休眠 / 代理
  applyPrefs();

  // 链接打开方式：对话里的外链按设置交给系统浏览器或拦在本窗口
  app.on('web-contents-created', (_event, contents) => {
    if (contents.getType() !== 'webview') return;

    // 用户点进对话区（webview 是独立渲染进程，外层收不到 click）：
    // 通知外壳收起弹层，等价于「失焦消失」
    // 兜底：如果注入按钮用的是 location.href 而不是 window.open
    contents.on('will-navigate', (event, url) => {
      if (!url.startsWith('jzai://')) return;
      event.preventDefault();
      const action = url.slice('jzai://'.length).split(/[?#]/)[0];
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('console-action', action);
      }
    });

    contents.on('focus', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('webview-focus');
      }
    });
    contents.setWindowOpenHandler(({ url }) => {
      // 注入到控制台侧栏里的按钮，用 jzai:// 动作回传点击
      if (url.startsWith('jzai://pref/')) {
        const parts = url.slice('jzai://'.length).split('/');
        const key = (parts[1] || '').trim();
        const value = parts[2] === '1';
        if (key) applyPrefsPatch({ [key]: value });
        return { action: 'deny' };
      }
      if (url.startsWith('jzai://proxy/')) {
        const raw = decodeURIComponent(url.slice('jzai://proxy/'.length));
        applyPrefsPatch(raw ? { proxyUrl: raw, proxyMode: 'custom' } : { proxyUrl: '', proxyMode: 'direct' });
        return { action: 'deny' };
      }
      if (url.startsWith('jzai://')) {
        const action = url.slice('jzai://'.length).split(/[?#]/)[0];
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('console-action', action);
        }
        return { action: 'deny' };
      }
      const mode = readPrefs().linkMode || 'smart';
      if (/^https?:/i.test(url)) {
        if (mode === 'system') {
          try { shell.openExternal(url); } catch (error) { /* ignore */ }
          return { action: 'deny' };
        }
        if (mode === 'inapp') return { action: 'deny' };
      }
      return { action: 'allow' };
    });
  });

  // 启动快照：把本地关键文件状态一次性落盘，便于客户环境远程诊断
  try {
    const cfgPath = getOpenClawJsonPath();
    const tkPath = getPersistentTokenPath();
    const gwPath = getGatewayTokenPath();
    console.log('[StartupSnapshot] openclaw.json exists=', fs.existsSync(cfgPath));
    console.log('[StartupSnapshot] jianzhi-token.json exists=', fs.existsSync(tkPath));
    console.log('[StartupSnapshot] jianzhi-gateway-token.json exists=', fs.existsSync(gwPath));
    if (fs.existsSync(cfgPath)) {
      const raw = fs.readFileSync(cfgPath, 'utf-8');
      const cfg = JSON.parse(raw);
      console.log('[StartupSnapshot] openclaw.json top-level keys=', Object.keys(cfg).join(','));
      console.log('[StartupSnapshot] openclaw.json tools.allow count=', cfg.tools?.allow?.length);
      console.log('[StartupSnapshot] openclaw.json workspace=', cfg.agents?.defaults?.workspace);
      const apiKey = cfg.models?.providers?.['jianzhi-proxy']?.apiKey;
      const bridgeToken = cfg.plugins?.entries?.['jianzhi-bridge']?.config?.token;
      console.log('[StartupSnapshot] jianzhi-proxy apiKey prefix=', typeof apiKey === 'string' ? apiKey.slice(0, 10) + '...' : 'missing');
      console.log('[StartupSnapshot] jianzhi-bridge token prefix=', typeof bridgeToken === 'string' ? bridgeToken.slice(0, 10) + '...' : 'missing');
    }
    if (fs.existsSync(tkPath)) {
      const tk = JSON.parse(fs.readFileSync(tkPath, 'utf-8'));
      console.log('[StartupSnapshot] persistent token prefix=', tk.token ? tk.token.slice(0, 10) + '...' : 'missing');
      console.log('[StartupSnapshot] persistent coworkerId=', tk.coworkerId);
      console.log('[StartupSnapshot] persistent assignmentId=', tk.assignmentId);
      console.log('[StartupSnapshot] persistent mainUrl=', tk.mainUrl);
    }
  } catch (e) {
    console.error('[StartupSnapshot] 快照失败:', e.message);
  }

  registerProtocol();
  createWindow();
  createTray();
  watchSessionTranscripts();

  // 检查并执行自动激活
  if (hasTokenConfig()) {
    console.log('[Startup] 发现 token 配置，执行自动激活...');
    // 延迟执行，确保窗口已创建
    setTimeout(() => {
      autoActivate().then(success => {
        if (success) {
          // 激活成功，启动 gateway
          setTimeout(() => {
            if (fs.existsSync(getOpenClawJsonPath())) {
              startGateway();
            }
          }, 1000);
        }
      });
    }, 2000);
  }

  // macOS: dock 点击显示窗口
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });

  // 处理 deep link (Windows)
  app.on('second-instance', (e, cmdLine) => {
    // 已有实例在跑（常见于「最小化到托盘」后再双击图标）：拉回窗口，不要重开一份
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (!mainWindow.isVisible()) mainWindow.show();
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
      console.log('[Window] 第二个实例被拦截，已恢复已有窗口');
    }
    for (const arg of cmdLine) {
      if (arg.startsWith(`${PROTOCOL_SCHEME}://`)) {
        const url = new URL(arg);
        if (url.hostname === 'enroll' && mainWindow) {
          const token = url.searchParams.get('token');
          mainWindow.webContents.send('enroll-token', { token });
        }
      }
    }
  });
});

app.on('window-all-closed', () => {
  // macOS: 保持运行
  if (process.platform !== 'darwin') {
    app.quit();
  }
});

/**
 * 控制台产物补丁：启动时按清单打补丁（CSS 追加 / JS 文本替换），幂等。
 * OpenClaw 整包升级会把这些产物换回原版，所以每次启动都要检查一遍。
 * 锚点找不到或出现次数不符就跳过，宁可保持原样也不改坏页面。
 */
/**
 * 顶栏按钮 / 侧栏折叠的现场取证。
 * 每次启动写一份到 userData/ui-diag.json：顶栏按钮的命中测试、webview 就绪标记、
 * 以及控制台内 .shell 的 class 与 .shell-nav 的计算样式。
 */
function runUiSelfCheck(win) {
  if (!win || win.isDestroyed()) return;
  const probe = `(async () => {
    const wv = document.getElementById('gatewayWebview');
    const rectOf = (el) => {
      const b = el.getBoundingClientRect();
      return [Math.round(b.x), Math.round(b.y), Math.round(b.width), Math.round(b.height)];
    };
    const out = {
      dpr: window.devicePixelRatio,
      inner: [innerWidth, innerHeight],
      ready: !!(wv && wv.__jzReady),
      wvUrl: wv && wv.getURL ? wv.getURL() : '',
      sideCollapsed: localStorage.getItem('cw.sideCollapsed'),
      issues: []
    };
    ['.topbar', '.tb-sp'].forEach((sel) => {
      const el = document.querySelector(sel);
      if (el) out[sel] = rectOf(el);
    });
    ['btnCollapse', 'btnSearch', 'btnFilter', 'btnTopLog'].forEach((id) => {
      const el = document.getElementById(id);
      if (!el) { out.issues.push(id + ':missing'); return; }
      const b = el.getBoundingClientRect();
      const hit = document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2);
      if (!hit || !(hit === el || el.contains(hit))) {
        out.issues.push(id + ':hit=' + (hit ? (hit.id || hit.tagName) : 'null'));
      }
    });
    try {
      if (wv && wv.__jzReady) {
        out.guest = await wv.executeJavaScript("(function(){var s=document.querySelector('.shell');var n=document.querySelector('.shell-nav');var cs=n?getComputedStyle(n):null;return {shell:s?Array.from(s.classList).join(' '):'NO_SHELL',nav:cs?[cs.display,cs.width,cs.pointerEvents].join('|'):'NO_NAV'};})()");
      }
    } catch (e) {
      out.guestErr = String((e && e.message) || e);
    }
    return out;
  })()`;
  win.webContents.executeJavaScript(probe).then((info) => {
    try {
      const file = path.join(app.getPath('userData'), 'ui-diag.json');
      fs.writeFileSync(file, JSON.stringify(info, null, 2), 'utf8');
      console.log('[UI自检]', JSON.stringify(info));
    } catch (err) {
      console.warn('[UI自检] 写入失败:', err.message);
    }
  }).catch(() => {});
}

function applyConsolePatches() {
  try {
    const assetsDir = path.join(__dirname, '..', 'openclaw', 'dist', 'control-ui', 'assets');
    const manifestPath = path.join(__dirname, 'renderer', 'console-patches.json');
    if (!fs.existsSync(assetsDir) || !fs.existsSync(manifestPath)) return;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const list = Array.isArray(manifest.patches) ? manifest.patches : [];
    const files = fs.readdirSync(assetsDir);

    for (const patch of list) {
      if (!patch || !patch.glob) continue;
      const re = new RegExp(patch.glob);
      const targets = files.filter((f) => re.test(f));

      for (const name of targets) {
        const full = path.join(assetsDir, name);
        let raw;
        try {
          raw = fs.readFileSync(full, 'utf8');
        } catch (error) {
          continue;
        }
        const backup = `${full}.bak-jz`;

        if (patch.kind === 'append') {
          const src = path.join(__dirname, 'renderer', patch.file || '');
          if (!fs.existsSync(src)) {
            console.warn('[Patch] 缺少内容文件，跳过', patch.id, src);
            continue;
          }
          const body = fs.readFileSync(src, 'utf8').trim();
          // 幂等覆盖：已有 marker 就用最新内容替换 marker 之后的整段。
          // 只判断「有 marker 就跳过」会导致改了 console-skin.css 重启也不生效。
          const at = raw.indexOf(patch.marker);
          const head = at >= 0 ? raw.slice(0, at) : raw.replace(/\s*$/, '') + '\n';
          const next = head + patch.marker + '\n' + body + '\n';
          // 换行差异不算内容变化，否则每次启动都会重写一遍
          const norm = (s) => s.replace(/\r\n/g, '\n');
          if (norm(next) === norm(raw)) continue;
          if (!fs.existsSync(backup)) fs.copyFileSync(full, backup);
          fs.writeFileSync(full, next, 'utf8');
          console.log('[Patch] 已写入', patch.id, '->', name, at >= 0 ? '(更新)' : '(追加)');
          continue;
        }

        if (patch.kind === 'replace') {
          if (!patch.find || typeof patch.replace !== 'string') continue;
          if (!raw.includes(patch.find)) {
            // 已经替换过就静默跳过；从未命中则记录，提示上游可能改名
            if (!raw.includes(patch.replace)) console.warn('[Patch] 锚点缺失，跳过', patch.id, name);
            continue;
          }
          const count = raw.split(patch.find).length - 1;
          if (patch.expect && count !== patch.expect) {
            console.warn('[Patch] 锚点次数不符，跳过', patch.id, name, 'count=' + count);
            continue;
          }
          if (!fs.existsSync(backup)) fs.copyFileSync(full, backup);
          fs.writeFileSync(full, raw.split(patch.find).join(patch.replace), 'utf8');
          console.log('[Patch] 已替换', patch.id, '->', name, 'x' + count);
        }
      }
    }
  } catch (error) {
    console.warn('[Patch] 执行失败:', error.message);
  }
}

let quitting = false;
app.on('before-quit', (event) => {
  if (quitting) return;
  quitting = true;
  app.isQuitting = true;
  console.log('[APP] before-quit - 清理资源');

  const pending = gatewayProcess && !gatewayProcess.killed ? gatewayProcess : null;
  stopGateway();

  // 清理微信登录进程
  if (typeof wechatLoginProcess !== 'undefined' && wechatLoginProcess) {
    console.log('[APP] 清理微信登录进程');
    try {
      wechatLoginProcess.kill();
    } catch (e) {
      console.error('[APP] 清理微信登录进程失败:', e);
    }
  }

  // 等 gateway 真正退出后再让 app 退，避免遗留孤儿进程占用 18789 端口。
  if (pending) {
    event.preventDefault();
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      console.log('[APP] gateway 已退出，继续 app.quit()');
      app.quit();
    };
    pending.once('exit', finish);
    // 最多再等 3 秒；stopGateway 内部 2s 后已 SIGKILL。
    setTimeout(finish, 3000);
  }
});

// 单实例锁 (可通过 --multi-instance 参数禁用，用于调试)
// 注意：此代码必须在 app.whenReady() 之后执行，否则会导致 app.quit() 无效
console.log('[SINGLE-INSTANCE] ===== 开始单实例锁检查 =====');
const allowMultiInstance = process.argv.includes('--multi-instance');
console.log('[SINGLE-INSTANCE] 检查 --multi-instance 参数:', allowMultiInstance);
if (allowMultiInstance) {
  console.warn('[SINGLE-INSTANCE] --multi-instance 参数已设置，允许多实例运行');
}

const gotLock = allowMultiInstance ? true : app.requestSingleInstanceLock();
console.log('[SINGLE-INSTANCE] app.requestSingleInstanceLock() 返回:', gotLock);

if (!gotLock) {
  console.error('[SINGLE-INSTANCE] 检测到已有实例运行，此实例将退出');
  console.error('[SINGLE-INSTANCE] 可能原因：');
  console.error('[SINGLE-INSTANCE] 1. 前一次运行的进程未正常退出（僵尸进程）');
  console.error('[SINGLE-INSTANCE] 2. 用户重复双击了exe文件');
  console.error('[SINGLE-INSTANCE] 3. 任务管理器中有残留的 JZAI-CoWorker 进程');
  console.error('[SINGLE-INSTANCE] 解决方案：请检查任务管理器并结束所有相关进程');
  console.error('[SINGLE-INSTANCE] 调试：如需绕过单实例锁，使用 --multi-instance 参数');
  console.error('[SINGLE-INSTANCE] 调用 app.quit()...');
  app.quit();
  console.error('[SINGLE-INSTANCE] app.quit() 已调用');
} else {
  console.log('[SINGLE-INSTANCE] 单实例锁获取成功，这是主实例');
  app.on('second-instance', () => {
    console.log('[SINGLE-INSTANCE] 收到第二个实例启动请求');
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });
}
