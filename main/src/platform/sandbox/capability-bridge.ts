/**
 * 能力桥（MC16 / T-P-23）：插件经 host.call 请求宿主能力时，平台层的检查与转发。
 *
 * 两层检查，任一层不通过都拒绝：
 * 1. 平台（本文件）：能力必须同时在制品申请（prepare 时的 capabilities）与本次调用的 bridgePolicy 中；
 *    限制调用次数、输入大小、单次超时与整体截止时间；不满足时宿主处理函数不会被调用；
 * 2. 宿主（企业套件 backend-adapter）：在处理函数中按能力批准（bme_plugin_grant 对当前 digest）、
 *    宿主是否开放与当前用户的业务权限判定，并执行。
 * 每次拒绝写摘要审计（sandbox_bridge_denied）；成功的调用计入本次 invoke 的审计摘要。
 */
import { BridgeReply, bridgeError } from './runner/runner-protocol';
import {
  HttpOperationRef, SandboxBridgeCall, SandboxBridgeHandler, SandboxBridgePolicy, SandboxError, SandboxErrorCode,
} from './sandbox.types';

const CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const DEFAULT_CAPABILITY_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_INPUT_BYTES = 65_536;
const MAX_RESULT_BYTES = 1_000_000;

export interface BridgeArtifactInfo {
  handle: string;
  hostAppId: string;
  appId: string;
  version: string;
  artifactId: string;
  digest: string;
  mode: 'pure' | 'bridged';
  capabilities: readonly string[];
  http: readonly HttpOperationRef[];
}

export interface BridgeSessionInit {
  sessionId: string;
  artifact: BridgeArtifactInfo;
  entry: string;
  userId?: string;
  context?: Record<string, unknown>;
  idempotencyKey?: string;
  policy?: SandboxBridgePolicy;
  maxBridgeCalls: number;
  deadline: number;
}

interface CapabilityAllowance {
  maxCalls: number;
  timeoutMs: number;
  maxInputBytes: number;
  calls: number;
}

interface Session extends BridgeSessionInit {
  capabilities: Map<string, CapabilityAllowance>;
  httpOps: Map<string, { maxCalls: number; calls: number }>;
  totalCalls: number;
  seq: number;
  closed: boolean;
  stats: { calls: Record<string, number>; denied: number; http: number };
}

export interface HttpFetchInput {
  artifact: BridgeArtifactInfo;
  userId?: string;
  connectionId: string;
  operationId: string;
  request: unknown;
  deadline: number;
}

export interface CapabilityBridgeDeps {
  handlerFor(hostAppId: string): SandboxBridgeHandler | undefined;
  http(input: HttpFetchInput): Promise<unknown>;
  audit(hostAppId: string, action: 'sandbox_bridge_denied', detail: Record<string, unknown>): Promise<void> | void;
  now?: () => number;
}

export function bridgeOk(value: unknown): BridgeReply {
  return { tag: 'ok', val: JSON.stringify(value === undefined ? null : value) };
}

/** 宿主处理函数抛出的错误 → 交给插件的错误码与消息（不带堆栈） */
export function codeOfHostError(err: any): { code: string; message: string } {
  const status = typeof err?.getStatus === 'function' ? safeStatus(err) : err?.status ?? err?.statusCode;
  let code: string = typeof err?.code === 'string' && CODE_RE.test(err.code) ? err.code : '';
  if (!code && status === 403) code = 'FORBIDDEN';
  if (!code && status === 404) code = 'NOT_FOUND';
  if (!code && status === 409) code = 'CONFLICT';
  if (!code && typeof status === 'number' && status >= 400 && status < 500) code = 'BAD_REQUEST';
  if (!code) code = 'PLUGIN_BRIDGE_HOST_ERROR';
  const message = typeof err?.message === 'string' ? err.message : String(err);
  return { code, message: message.slice(0, 300) };
}

function safeStatus(err: any): number | undefined {
  try {
    return err.getStatus();
  } catch {
    return undefined;
  }
}

export class CapabilityBridge {
  private readonly sessions = new Map<string, Session>();
  private readonly now: () => number;

  constructor(private readonly deps: CapabilityBridgeDeps) {
    this.now = deps.now ?? Date.now;
  }

  open(init: BridgeSessionInit): void {
    const declared = new Set(init.artifact.capabilities);
    const capabilities = new Map<string, CapabilityAllowance>();
    for (const grant of init.policy?.capabilities ?? []) {
      const g = typeof grant === 'string' ? { id: grant } : grant;
      // 制品没有申请的能力即使出现在 bridgePolicy 中也不开放
      if (!declared.has(g.id)) continue;
      capabilities.set(g.id, {
        maxCalls: g.maxCalls ?? init.maxBridgeCalls,
        timeoutMs: g.timeoutMs ?? DEFAULT_CAPABILITY_TIMEOUT_MS,
        maxInputBytes: g.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES,
        calls: 0,
      });
    }
    const declaredHttp = new Set(init.artifact.http.map(h => `${h.connectionId}/${h.operationId}`));
    const httpOps = new Map<string, { maxCalls: number; calls: number }>();
    for (const op of init.policy?.http ?? []) {
      const key = `${op.connectionId}/${op.operationId}`;
      if (!declaredHttp.has(key)) continue;
      httpOps.set(key, { maxCalls: op.maxCalls ?? init.maxBridgeCalls, calls: 0 });
    }
    this.sessions.set(init.sessionId, {
      ...init,
      capabilities,
      httpOps,
      totalCalls: 0,
      seq: 0,
      closed: false,
      stats: { calls: {}, denied: 0, http: 0 },
    });
  }

  /** 结束会话，返回本次调用的桥调用摘要 */
  close(sessionId: string): Session['stats'] & { total: number } {
    const s = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    if (!s) return { calls: {}, denied: 0, http: 0, total: 0 };
    s.closed = true;
    return { ...s.stats, total: s.totalCalls };
  }

  activeSessions(): number {
    return this.sessions.size;
  }

  async call(params: { call?: unknown; capability?: unknown; input?: unknown }): Promise<BridgeReply> {
    const s = this.sessionOf(params.call);
    if (!s) return bridgeError('PLUGIN_BRIDGE_UNAVAILABLE', 'the invocation is no longer active');
    const capability = typeof params.capability === 'string' ? params.capability : '';
    if (s.artifact.mode !== 'bridged') return this.deny(s, 'PLUGIN_BRIDGE_UNAVAILABLE', capability, 'pure artifacts cannot use the bridge');
    const allowance = s.capabilities.get(capability);
    if (!allowance) {
      return this.deny(s, 'PLUGIN_CAPABILITY_NOT_GRANTED', capability, `capability ${capability || '(empty)'} is not granted for this invocation`);
    }
    if (s.totalCalls >= s.maxBridgeCalls || allowance.calls >= allowance.maxCalls) {
      return this.deny(s, 'PLUGIN_BRIDGE_CALL_LIMIT', capability, 'bridge call limit reached');
    }
    const raw = typeof params.input === 'string' ? params.input : '';
    if (Buffer.byteLength(raw, 'utf8') > allowance.maxInputBytes) {
      return this.deny(s, 'PLUGIN_BRIDGE_INPUT_TOO_LARGE', capability, `input exceeds ${allowance.maxInputBytes} bytes`);
    }
    let input: unknown;
    try {
      input = JSON.parse(raw);
    } catch {
      return this.deny(s, 'PLUGIN_BRIDGE_INPUT_INVALID', capability, 'input must be JSON text');
    }
    const handler = this.deps.handlerFor(s.artifact.hostAppId);
    if (!handler) return bridgeError('PLUGIN_BRIDGE_UNAVAILABLE', 'the host has not registered a bridge handler');
    s.totalCalls++;
    allowance.calls++;
    s.seq++;
    s.stats.calls[capability] = (s.stats.calls[capability] ?? 0) + 1;
    const call: SandboxBridgeCall = {
      sessionId: s.sessionId,
      hostAppId: s.artifact.hostAppId,
      appId: s.artifact.appId,
      version: s.artifact.version,
      artifactId: s.artifact.artifactId,
      digest: s.artifact.digest,
      entry: s.entry,
      capability,
      input,
      ...(s.userId ? { userId: s.userId } : {}),
      ...(s.idempotencyKey ? { idempotencyKey: `${s.idempotencyKey}:${capability}:${s.seq}` } : {}),
      ...(s.context ? { context: s.context } : {}),
    };
    // 整体墙钟由 runner 计时并终止插件（PLUGIN_TIMEOUT）；这里只按能力的单次超时等待，
    // 会话截止时间（调用墙钟加宽限）兜底，避免处理函数在调用结束后仍占用会话
    const timeoutMs = Math.max(1, Math.min(allowance.timeoutMs, s.deadline - this.now()));
    try {
      const result = await withTimeout(Promise.resolve().then(() => handler(call)), timeoutMs);
      if (s.closed) return bridgeError('PLUGIN_BRIDGE_UNAVAILABLE', 'the invocation is no longer active');
      const reply = bridgeOk(result);
      if (Buffer.byteLength(reply.val, 'utf8') > MAX_RESULT_BYTES) return bridgeError('PLUGIN_BRIDGE_HOST_ERROR', 'host result is too large');
      return reply;
    } catch (err: any) {
      if (err instanceof BridgeTimeout) return bridgeError('PLUGIN_BRIDGE_TIMEOUT', `capability ${capability} did not answer within ${timeoutMs} ms`);
      const { code, message } = codeOfHostError(err);
      if (code === 'FORBIDDEN') {
        s.stats.denied++;
        await this.audit(s, code, capability);
      }
      return bridgeError(code, message);
    }
  }

  async http(params: { call?: unknown; connection?: unknown; operation?: unknown; request?: unknown }): Promise<BridgeReply> {
    const s = this.sessionOf(params.call);
    if (!s) return bridgeError('PLUGIN_BRIDGE_UNAVAILABLE', 'the invocation is no longer active');
    const connectionId = typeof params.connection === 'string' ? params.connection : '';
    const operationId = typeof params.operation === 'string' ? params.operation : '';
    const label = `http:${connectionId}/${operationId}`;
    if (s.artifact.mode !== 'bridged') return this.deny(s, 'PLUGIN_BRIDGE_UNAVAILABLE', label, 'pure artifacts cannot use the bridge');
    const allowance = s.httpOps.get(`${connectionId}/${operationId}`);
    if (!allowance) return this.deny(s, 'PLUGIN_CAPABILITY_NOT_GRANTED', label, `http operation ${connectionId}/${operationId} is not granted for this invocation`);
    if (s.totalCalls >= s.maxBridgeCalls || allowance.calls >= allowance.maxCalls) {
      return this.deny(s, 'PLUGIN_BRIDGE_CALL_LIMIT', label, 'bridge call limit reached');
    }
    const raw = typeof params.request === 'string' ? params.request : '';
    if (Buffer.byteLength(raw, 'utf8') > 1_048_576) return this.deny(s, 'PLUGIN_BRIDGE_INPUT_TOO_LARGE', label, 'request exceeds 1 MB');
    let request: unknown;
    try {
      request = raw ? JSON.parse(raw) : {};
    } catch {
      return this.deny(s, 'PLUGIN_BRIDGE_INPUT_INVALID', label, 'request must be JSON text');
    }
    s.totalCalls++;
    allowance.calls++;
    s.stats.http++;
    try {
      const result = await this.deps.http({
        artifact: s.artifact, userId: s.userId, connectionId, operationId, request, deadline: s.deadline,
      });
      return bridgeOk(result);
    } catch (err: any) {
      if (err instanceof SandboxError) return bridgeError(err.code, err.message.replace(/^[A-Z_]+: /, ''));
      const { code, message } = codeOfHostError(err);
      return bridgeError(code, message);
    }
  }

  private sessionOf(call: unknown): Session | undefined {
    const s = typeof call === 'string' ? this.sessions.get(call) : undefined;
    if (!s || s.closed || this.now() > s.deadline) return undefined;
    return s;
  }

  private async deny(s: Session, code: SandboxErrorCode, capability: string, message: string): Promise<BridgeReply> {
    s.stats.denied++;
    await this.audit(s, code, capability);
    return bridgeError(code, message);
  }

  private async audit(s: Session, code: string, capability: string): Promise<void> {
    try {
      await this.deps.audit(s.artifact.hostAppId, 'sandbox_bridge_denied', {
        appId: s.artifact.appId,
        artifactId: s.artifact.artifactId,
        digest: s.artifact.digest,
        entry: s.entry,
        capability,
        code,
        userId: s.userId ?? null,
      });
    } catch {
      /* 审计失败不影响拒绝 */
    }
  }
}

class BridgeTimeout extends Error {}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BridgeTimeout()), ms);
    promise.then(
      v => { clearTimeout(timer); resolve(v); },
      e => { clearTimeout(timer); reject(e); },
    );
  });
}
