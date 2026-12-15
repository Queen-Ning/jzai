/**
 * 受控 HTTP 桥（MC16 / T-P-23）：插件只能选择「连接 + 操作」，不能给出 URL。
 *
 * 操作登记在见智连接（连接器 manifest.yaml）的 httpOperations 中，由管理员维护：
 *   httpOperations:
 *     - id: create-shipment
 *       method: POST
 *       origin: https://carrier.example.com      # 只允许 https，不带路径
 *       path: /v1/ship/{orderId}                  # {name} 由插件的 pathParams 填入
 *       query: [ref]                              # 允许插件给出的查询参数名
 *       auth: { header: Authorization, value: "Bearer {api_key}" }   # {字段} 取自连接凭据
 *       timeoutMs: 10000
 *       maxResponseBytes: 1048576
 *
 * 检查：操作必须在本次调用开放的 HTTP 操作中（能力桥已核对）；当前用户可以使用该连接；
 * 目标地址解析后不能是回环、私网、链路本地、组播等内部地址（连接时固定使用检查过的地址，防止 DNS 重绑定）；
 * 重定向只允许同一 origin 且路径符合模板，每一跳重新检查；响应不超过 1MB。
 * 密钥由桥注入请求头，返回给插件的头与正文中出现的密钥值替换为 [REDACTED]；审计只记连接、操作、状态与字节数。
 */
import * as dns from 'dns';
import * as https from 'https';
import * as net from 'net';
import { z } from 'zod';
import { BridgeArtifactInfo, HttpFetchInput } from './capability-bridge';
import { SandboxError } from './sandbox.types';

export const MAX_HTTP_RESPONSE_BYTES = 1_048_576;
const MAX_REDIRECTS = 3;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const PARAM_VALUE_RE = /^[A-Za-z0-9._~@:-]{1,200}$/;
const PLUGIN_HEADERS = new Set(['content-type', 'accept']);

export const httpOperationSchema = z.object({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/),
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
  origin: z.string().max(300),
  path: z.string().regex(/^\/[A-Za-z0-9._~!$&'()*+,;=:@%/{}-]*$/).max(500),
  query: z.array(z.string().regex(/^[A-Za-z0-9._-]{1,64}$/)).max(32).optional(),
  auth: z.object({
    header: z.string().regex(/^[A-Za-z0-9-]{1,64}$/),
    value: z.string().max(500),
  }).strict().optional(),
  timeoutMs: z.number().int().min(100).max(60_000).optional(),
  maxResponseBytes: z.number().int().min(1).max(MAX_HTTP_RESPONSE_BYTES).optional(),
}).strict();
export type HttpOperation = z.infer<typeof httpOperationSchema>;

const pluginRequestSchema = z.object({
  pathParams: z.record(z.string(), z.union([z.string(), z.number()])).optional(),
  query: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  headers: z.record(z.string(), z.string().max(200)).optional(),
  body: z.unknown().optional(),
  bodyText: z.string().max(MAX_HTTP_RESPONSE_BYTES).optional(),
}).strict();

export interface HttpConnectionInfo {
  name: string;
  enabled: boolean;
  authSystem?: string;
  authScope?: 'global' | 'user';
  httpOperations?: unknown[];
}

export interface TransportRequest {
  url: URL;
  method: string;
  headers: Record<string, string>;
  body?: Buffer;
  /** 已检查过的目标地址：连接时固定使用 */
  address: string;
  family: 4 | 6;
  timeoutMs: number;
  maxBytes: number;
}

export interface TransportResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  /** 超过 maxBytes 时为 true（已中止读取） */
  truncated: boolean;
}

export interface HttpBridgeDeps {
  connection(name: string): HttpConnectionInfo | undefined;
  canUse(name: string, userId: string): Promise<boolean>;
  credentials(userId: string | undefined, system: string, scope?: 'global' | 'user'): Promise<Record<string, string> | null> | Record<string, string> | null;
  audit(hostAppId: string, detail: Record<string, unknown>): Promise<void> | void;
  lookup?: (hostname: string) => Promise<Array<{ address: string; family: number }>>;
  transport?: (req: TransportRequest) => Promise<TransportResponse>;
  now?: () => number;
}

// ── 地址检查 ──

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split('.').map(Number);
  return parts.length === 4 && parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255) ? parts : null;
}

function blockedIPv4(p: number[]): boolean {
  const [a, b, c] = p;
  return a === 0 || a === 10 || a === 127 || a >= 224
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    // 198.18.0.0/15（基准测试网段）不拦截：代理软件的 fake-ip 模式把所有外部域名解析到这一段
    || (a === 198 && b === 51 && c === 100)
    || (a === 203 && b === 0 && c === 113);
}

/** 把 IPv6 文本展开为 8 个 16 位组；格式不对返回 null */
export function expandIPv6(input: string): number[] | null {
  let s = input.toLowerCase().split('%')[0];
  let v4: number[] = [];
  const m = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (m) {
    const p = ipv4Parts(m[2]);
    if (!p) return null;
    v4 = [(p[0] << 8) | p[1], (p[2] << 8) | p[3]];
    s = m[1].endsWith('::') ? m[1] : m[1].slice(0, -1);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (x: string) => (x === '' ? [] : x.split(':').map(h => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN)));
  const head = parse(halves[0]);
  const tail = halves.length === 2 ? parse(halves[1]) : [];
  if ([...head, ...tail].some(n => Number.isNaN(n))) return null;
  const fill = 8 - head.length - tail.length - v4.length;
  if (halves.length === 1) return fill === 0 ? [...head, ...v4] : null;
  if (fill < 1) return null;
  return [...head, ...new Array(fill).fill(0), ...tail, ...v4];
}

/** 是否为不允许访问的内部地址（回环、私网、链路本地、组播、文档、NAT64/映射地址中的内部 IPv4 等） */
export function isBlockedAddress(ip: string): boolean {
  if (net.isIPv4(ip)) return blockedIPv4(ipv4Parts(ip)!);
  if (!net.isIPv6(ip)) return true;
  const g = expandIPv6(ip);
  if (!g || g.length !== 8) return true;
  // ::、::1 与已废弃的 IPv4 兼容地址 ::a.b.c.d（::/96）
  if (g.slice(0, 6).every(x => x === 0)) return true;
  // ::ffff:a.b.c.d 与 64:ff9b::a.b.c.d：按其中的 IPv4 判断
  if ((g.slice(0, 5).every(x => x === 0) && g[5] === 0xffff) || (g[0] === 0x64 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0))) {
    return blockedIPv4([g[6] >> 8, g[6] & 0xff, g[7] >> 8, g[7] & 0xff]);
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true; // fc00::/7
  if ((g[0] & 0xffc0) === 0xfe80) return true; // fe80::/10
  if ((g[0] & 0xff00) === 0xff00) return true; // ff00::/8
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true; // 2001:db8::/32
  if (g[0] === 0x0100 && g.slice(1, 4).every(x => x === 0)) return true; // 100::/64
  return false;
}

async function defaultLookup(hostname: string): Promise<Array<{ address: string; family: number }>> {
  return dns.promises.lookup(hostname, { all: true, verbatim: true });
}

function defaultTransport(req: TransportRequest): Promise<TransportResponse> {
  return new Promise((resolve, reject) => {
    const r = https.request({
      protocol: 'https:',
      hostname: req.url.hostname,
      port: req.url.port || 443,
      path: `${req.url.pathname}${req.url.search}`,
      method: req.method,
      headers: req.headers,
      timeout: req.timeoutMs,
      // 固定使用已检查过的地址；证书仍按主机名校验。Node 的连接逻辑可能要求返回地址列表（all: true）
      lookup: (_host: string, opts: { all?: boolean } | undefined, cb: (err: Error | null, address: any, family?: number) => void) => (
        opts?.all ? cb(null, [{ address: req.address, family: req.family }]) : cb(null, req.address, req.family)
      ),
      agent: false,
    } as https.RequestOptions, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > req.maxBytes) {
          truncated = true;
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      const done = () => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === 'string') headers[k] = v;
          else if (Array.isArray(v)) headers[k] = v.join(', ');
        }
        resolve({ status: res.statusCode ?? 0, headers, body: Buffer.concat(chunks), truncated });
      };
      res.on('end', done);
      res.on('close', () => { if (truncated) done(); });
      res.on('error', err => (truncated ? done() : reject(err)));
    });
    r.on('timeout', () => r.destroy(new Error(`request timed out after ${req.timeoutMs} ms`)));
    r.on('error', reject);
    if (req.body) r.write(req.body);
    r.end();
  });
}

/** 路径模板 → 正则（{name} 为一个不含 / 的段），用于校验重定向目标 */
function templateRegex(template: string): RegExp {
  const escaped = template.split(/\{[A-Za-z0-9_]+\}/).map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${escaped.join('[^/]+')}$`);
}

function fillTemplate(template: string, params: Record<string, string | number>): string {
  return template.replace(/\{([A-Za-z0-9_]+)\}/g, (_m, name: string) => {
    const raw = params[name];
    if (raw === undefined) throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', `missing path parameter ${name}`);
    const value = String(raw);
    if (!PARAM_VALUE_RE.test(value) || value === '.' || value === '..') {
      throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', `path parameter ${name} has characters that are not allowed`);
    }
    return encodeURIComponent(value);
  });
}

function originOf(op: HttpOperation): URL {
  let url: URL;
  try {
    url = new URL(op.origin);
  } catch {
    throw new SandboxError('PLUGIN_HTTP_OPERATION_UNKNOWN', `operation ${op.id} has an invalid origin`);
  }
  if (url.protocol !== 'https:' || url.username || url.password || (url.pathname !== '/' && url.pathname !== '') || url.search || url.hash) {
    throw new SandboxError('PLUGIN_HTTP_DESTINATION_BLOCKED', `operation ${op.id} origin must be https://host[:port] without a path`);
  }
  return url;
}

/** 返回给插件前替换其中出现的密钥值 */
export function redactSecrets(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (s && s.length >= 4) out = out.split(s).join('[REDACTED]');
  }
  return out;
}

export class HttpBridge {
  private readonly lookup: NonNullable<HttpBridgeDeps['lookup']>;
  private readonly transport: NonNullable<HttpBridgeDeps['transport']>;
  private readonly now: () => number;

  constructor(private readonly deps: HttpBridgeDeps) {
    this.lookup = deps.lookup ?? defaultLookup;
    this.transport = deps.transport ?? defaultTransport;
    this.now = deps.now ?? Date.now;
  }

  /** 连接中登记的操作（格式不对的条目忽略） */
  operations(conn: HttpConnectionInfo): HttpOperation[] {
    const list: HttpOperation[] = [];
    for (const raw of conn.httpOperations ?? []) {
      const parsed = httpOperationSchema.safeParse(raw);
      if (parsed.success) list.push(parsed.data);
    }
    return list;
  }

  async fetch(input: HttpFetchInput): Promise<{ status: number; headers: Record<string, string>; body: string }> {
    const started = this.now();
    const audit = (outcome: string, extra: Record<string, unknown>) => this.audit(input.artifact, {
      connection: input.connectionId, operation: input.operationId, outcome, durationMs: this.now() - started, ...extra,
    });
    try {
      const result = await this.execute(input);
      await audit('success', { method: result.method, status: result.status, bytes: result.bytes, redirects: result.redirects });
      return { status: result.status, headers: result.headers, body: result.body };
    } catch (err: any) {
      const code = err instanceof SandboxError ? err.code : 'PLUGIN_HTTP_FAILED';
      await audit(code === 'PLUGIN_HTTP_DESTINATION_BLOCKED' ? 'blocked' : 'error', { code, ...(err?.detail ?? {}) });
      if (err instanceof SandboxError) throw err;
      throw new SandboxError('PLUGIN_HTTP_FAILED', String(err?.message ?? err).slice(0, 200));
    }
  }

  private async execute(input: HttpFetchInput) {
    const conn = this.deps.connection(input.connectionId);
    if (!conn || !conn.enabled) throw new SandboxError('PLUGIN_HTTP_OPERATION_UNKNOWN', `connection ${input.connectionId} not found or disabled`);
    const op = this.operations(conn).find(o => o.id === input.operationId);
    if (!op) throw new SandboxError('PLUGIN_HTTP_OPERATION_UNKNOWN', `operation ${input.operationId} is not registered on connection ${input.connectionId}`);
    if (!input.userId) throw new SandboxError('FORBIDDEN', 'http operations require an invocation user');
    if (!(await this.deps.canUse(conn.name, input.userId))) throw new SandboxError('FORBIDDEN', `user may not use connection ${conn.name}`);

    const parsed = pluginRequestSchema.safeParse(input.request ?? {});
    if (!parsed.success) {
      throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', parsed.error.issues.map(i => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`).join('; '));
    }
    const req = parsed.data;
    const origin = originOf(op);
    const url = new URL(fillTemplate(op.path, req.pathParams ?? {}), origin);
    const allowedQuery = new Set(op.query ?? []);
    for (const [k, v] of Object.entries(req.query ?? {})) {
      if (!allowedQuery.has(k)) throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', `query parameter ${k} is not allowed by operation ${op.id}`);
      url.searchParams.set(k, String(v));
    }
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (!PLUGIN_HEADERS.has(k.toLowerCase())) throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', `header ${k} may not be set by plugins`);
      if (/[\r\n]/.test(v)) throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', `header ${k} has an invalid value`);
      headers[k.toLowerCase()] = v;
    }
    let body: Buffer | undefined;
    if (req.bodyText !== undefined || req.body !== undefined) {
      if (op.method === 'GET' || op.method === 'DELETE') throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', `${op.method} requests cannot have a body`);
      body = Buffer.from(req.bodyText ?? JSON.stringify(req.body), 'utf8');
      if (body.length > MAX_HTTP_RESPONSE_BYTES) throw new SandboxError('PLUGIN_HTTP_REQUEST_INVALID', 'request body exceeds 1 MB');
      if (!headers['content-type']) headers['content-type'] = req.bodyText !== undefined ? 'text/plain; charset=utf-8' : 'application/json';
      headers['content-length'] = String(body.length);
    }

    // 密钥注入（插件看不到）
    const secrets: string[] = [];
    if (op.auth) {
      const creds = conn.authSystem
        ? await this.deps.credentials(input.userId, conn.authSystem, conn.authScope)
        : null;
      let missing: string | undefined;
      const value = op.auth.value.replace(/\{([A-Za-z0-9_]+)\}/g, (_m, field: string) => {
        const v = creds?.[field];
        if (typeof v !== 'string' || !v) {
          missing = field;
          return '';
        }
        secrets.push(v);
        return v;
      });
      if (missing !== undefined) throw new SandboxError('PLUGIN_HTTP_CREDENTIAL_MISSING', `connection ${conn.name} has no credential field ${missing}`);
      if (/[\r\n]/.test(value)) throw new SandboxError('PLUGIN_HTTP_CREDENTIAL_MISSING', 'credential contains line breaks');
      headers[op.auth.header.toLowerCase()] = value;
    }

    const pathRe = templateRegex(op.path);
    const maxBytes = op.maxResponseBytes ?? MAX_HTTP_RESPONSE_BYTES;
    let current = url;
    let method: string = op.method;
    let currentBody = body;
    for (let hop = 0; ; hop++) {
      const remaining = input.deadline - this.now();
      if (remaining <= 0) throw new SandboxError('PLUGIN_BRIDGE_TIMEOUT', 'invocation deadline reached');
      const target = await this.resolveTarget(current);
      const res = await this.transport({
        url: current, method, headers: { ...headers, host: current.host }, body: currentBody,
        address: target.address, family: target.family,
        timeoutMs: Math.min(op.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS, remaining), maxBytes,
      });
      if (res.truncated || res.body.length > maxBytes) throw new SandboxError('PLUGIN_HTTP_RESPONSE_TOO_LARGE', `response exceeds ${maxBytes} bytes`);
      const location = res.headers.location;
      if (res.status >= 300 && res.status < 400 && location) {
        if (hop >= MAX_REDIRECTS) throw new SandboxError('PLUGIN_HTTP_DESTINATION_BLOCKED', 'too many redirects');
        let next: URL;
        try {
          next = new URL(location, current);
        } catch {
          throw new SandboxError('PLUGIN_HTTP_DESTINATION_BLOCKED', 'redirect location is invalid');
        }
        if (next.protocol !== 'https:' || next.origin !== origin.origin || !pathRe.test(next.pathname)) {
          throw new SandboxError('PLUGIN_HTTP_DESTINATION_BLOCKED', `redirect to ${next.protocol}//${next.host}${next.pathname} is outside the operation`, { redirect: `${next.protocol}//${next.host}` });
        }
        if (res.status === 303) {
          method = 'GET';
          currentBody = undefined;
          delete headers['content-type'];
          delete headers['content-length'];
        }
        current = next;
        continue;
      }
      const outHeaders: Record<string, string> = {};
      if (res.headers['content-type']) outHeaders['content-type'] = redactSecrets(res.headers['content-type'], secrets);
      return {
        method: op.method,
        status: res.status,
        headers: outHeaders,
        body: redactSecrets(res.body.toString('utf8'), secrets),
        bytes: res.body.length,
        redirects: hop,
      };
    }
  }

  private async resolveTarget(url: URL): Promise<{ address: string; family: 4 | 6 }> {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    let addresses: Array<{ address: string; family: number }>;
    if (net.isIP(host)) {
      addresses = [{ address: host, family: net.isIPv6(host) ? 6 : 4 }];
    } else {
      try {
        addresses = await this.lookup(host);
      } catch (err: any) {
        throw new SandboxError('PLUGIN_HTTP_FAILED', `cannot resolve ${host}: ${err?.code ?? err?.message ?? err}`);
      }
    }
    if (addresses.length === 0) throw new SandboxError('PLUGIN_HTTP_FAILED', `cannot resolve ${host}`);
    // 任一解析结果是内部地址都拒绝（避免轮询到内网）
    const blocked = addresses.find(a => isBlockedAddress(a.address));
    if (blocked) {
      throw new SandboxError('PLUGIN_HTTP_DESTINATION_BLOCKED', `${host} resolves to an internal address`, { host, address: blocked.address });
    }
    const first = addresses[0];
    return { address: first.address, family: first.family === 6 ? 6 : 4 };
  }

  private async audit(artifact: BridgeArtifactInfo, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.deps.audit(artifact.hostAppId, {
        appId: artifact.appId, artifactId: artifact.artifactId, digest: artifact.digest, ...detail,
      });
    } catch {
      /* 审计失败不影响结果 */
    }
  }
}
