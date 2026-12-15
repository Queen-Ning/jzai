/**
 * 隔离插件运行平台（MC16，企业套件 T-P-23）。
 *
 * 首方宿主（声明 platform:sandbox 的 io.jzai.* 应用，如企业套件）经 ctx.platform.sandbox 使用：
 * - prepareArtifact：核对摘要、组件 import 与 export，在 runner 中转译、编译并试实例化；
 *   只能为 tags 含 hosted-by:{宿主} 的托管应用准备制品；同一应用版本、制品与摘要重复准备返回同一句柄；
 * - invoke：校验入口与输入 schema，在 runner 中以新实例执行，按限额终止，校验输出 schema；
 *   bridged 制品可经能力桥（宿主处理函数）与 HTTP 桥访问外部；
 * - disposeArtifact / disposeVersion：等待进行中的调用结束后回收；
 * - 宿主或托管应用停用、卸载时，平台回收它们的全部制品（disposeForApp）。
 *
 * 制品字节只保存在主台进程内存中（runner 重启后重新准备），不写磁盘；审计保留在 jz_app_audit_log。
 */
import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import Ajv, { ValidateFunction } from 'ajv';
import { createHash, randomUUID } from 'crypto';
import * as os from 'os';
import * as path from 'path';
import { DbService } from '../../db/db.service';
import { AppConfigService } from '../../config/app-config.service';
import { McpRegistryService } from '../../capability/mcp/mcp-registry.service';
import { CredentialService } from '../../capability/skill/credential.service';
import { AppRegistryService } from '../app-store/services/app-registry.service';
import { AppAuditService, AuditAction } from '../app-store/services/app-audit.service';
import { AppLogService } from '../app-store/services/app-log.service';
import { loadActiveUser, userPrincipalOf } from '../app-store/services/active-user';
import { HOSTED_BY_TAG_PREFIX } from '../app-store/app-state';
import { APP_PROCESS_EXITED } from '../app-store/runtime/process/rpc-channel';
import { resolveSandboxSettings, SandboxSettings } from '../system/sandbox-config';
import { checkComponent } from './component-inspect';
import { CapabilityBridge } from './capability-bridge';
import { HttpBridge } from './http-bridge';
import { SandboxRunnerClient } from './runner-client';
import { InvokeOutcome, PrepareResult, RUNNER_METHODS } from './runner/runner-protocol';
import {
  HOST_ABI_VERSION, HttpOperationRef, RUNNER_PROTOCOL_VERSION, SandboxArtifact, SandboxArtifactInput, SandboxBridgeHandler,
  SandboxError, SandboxErrorCode, SandboxHealth, SandboxInvokeRequest, SandboxInvokeResult, SandboxLimits,
  TRANSPILER_VERSION, sandboxArtifactInputSchema, sandboxInvokeRequestSchema,
} from './sandbox.types';

const IDEMPOTENCY_TTL_MS = 15 * 60_000;
const IDEMPOTENCY_MAX = 2_000;
const DRAIN_TIMEOUT_MS = 30_000;
const SESSION_GRACE_MS = 30_000;
const RUNTIME_FAILURES = new Set<SandboxErrorCode>([
  'PLUGIN_TRAP', 'PLUGIN_FUEL_EXHAUSTED', 'PLUGIN_MEMORY_LIMIT', 'PLUGIN_TIMEOUT', 'PLUGIN_RUNTIME_EXITED', 'PLUGIN_INSTANTIATE_FAILED',
]);
const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [REDACTED]'],
  [/\b(api[_-]?key|token|secret|password|passwd|authorization)(["']?\s*[:=]\s*["']?)[^\s"',;]{4,}/gi, '$1$2[REDACTED]'],
  [/\b(sk|pk|rk)-[A-Za-z0-9_-]{16,}/g, '[REDACTED]'],
];

interface ArtifactRecord extends SandboxArtifact {
  bytes: Uint8Array;
  validators: Map<string, { input?: ValidateFunction; output?: ValidateFunction }>;
  inflight: number;
  disposing: boolean;
  consecutiveFailures: number;
  circuitUntil: number;
  memoryBytes: number;
  key: string;
}

type Outcome = SandboxInvokeResult;

export function redactLogText(text: string): string {
  let out = text;
  for (const [re, rep] of SECRET_PATTERNS) out = out.replace(re, rep);
  return out;
}

function toBytes(value: unknown): Uint8Array {
  if (value instanceof Uint8Array) return value;
  if (typeof value === 'string') return new Uint8Array(Buffer.from(value, 'base64'));
  if (value && typeof value === 'object' && (value as any).type === 'Buffer' && Array.isArray((value as any).data)) {
    return Uint8Array.from((value as any).data);
  }
  throw new SandboxError('PLUGIN_ARTIFACT_INVALID', 'bytes must be a Uint8Array or base64 text');
}

function issues(err: { issues: ReadonlyArray<{ path: ReadonlyArray<PropertyKey>; message: string }> }): string {
  return err.issues.map(i => `${i.path.map(String).join('.') || '(root)'}: ${i.message}`).join('; ');
}

@Injectable()
export class SandboxService implements OnModuleDestroy {
  private readonly logger = new Logger('SandboxService');
  private readonly artifacts = new Map<string, ArtifactRecord>();
  private readonly handlers = new Map<string, SandboxBridgeHandler>();
  private readonly idempotency = new Map<string, { expiresAt: number; result?: Outcome; pending?: Promise<Outcome> }>();
  private readonly ajv = new Ajv({ allErrors: true, strict: false });
  private readonly bridge: CapabilityBridge;
  private readonly http: HttpBridge;
  private runner?: SandboxRunnerClient;
  /** 进行中的调用（会话号 → 制品），用于把插件日志归到托管应用 */
  private readonly calls = new Map<string, ArtifactRecord>();
  private active = 0;
  private preparing = 0;
  private readonly queue: Array<() => void> = [];

  constructor(
    private readonly db: DbService,
    private readonly moduleRef: ModuleRef,
    @Optional() private readonly appConfig?: AppConfigService,
    @Optional() private readonly mcpRegistry?: McpRegistryService,
    @Optional() private readonly credentials?: CredentialService,
  ) {
    this.http = new HttpBridge({
      connection: name => {
        const def = this.mcpRegistry?.get(name);
        return def ? { name: def.name, enabled: def.enabled, authSystem: def.authSystem, authScope: def.authScope, httpOperations: def.httpOperations } : undefined;
      },
      canUse: async (name, userId) => {
        const user = await loadActiveUser(this.db, userId);
        if (!user || !this.mcpRegistry) return false;
        // 以用户的真实主体（含角色权限）判定，与用户在对话中使用连接的规则相同
        const principal = userPrincipalOf(user, 'sandbox-http');
        return this.mcpRegistry.isAllowedForUser(name, user.id, principal.roleIds, principal);
      },
      credentials: (userId, system, scope) => this.credentials?.resolveCredentials(userId ?? '', system, scope) ?? null,
      audit: (hostAppId, detail) => this.audit(hostAppId, 'sandbox_http', detail),
    });
    this.bridge = new CapabilityBridge({
      handlerFor: hostAppId => this.handlers.get(hostAppId),
      http: input => this.http.fetch(input),
      audit: (hostAppId, action, detail) => this.audit(hostAppId, action, detail),
    });
  }

  // ── 配置与状态 ──

  settings(): SandboxSettings {
    return resolveSandboxSettings(this.appConfig?.getSystemConfig() ?? {});
  }

  isEnabled(): boolean {
    return this.settings().enabled;
  }

  private ensureEnabled(): SandboxSettings {
    const s = this.settings();
    if (!s.enabled) {
      throw new SandboxError('SANDBOX_NOT_ENABLED', '本实例未启用隔离插件运行平台（system.json sandbox.enabled 或环境变量 SANDBOX_ENABLED）');
    }
    return s;
  }

  health(): SandboxHealth {
    const s = this.settings();
    const status = this.runner?.status();
    const now = Date.now();
    return {
      enabled: s.enabled,
      runner: {
        state: status?.state ?? 'stopped',
        pid: status?.pid,
        restarts: status?.restarts ?? 0,
        detail: status?.detail,
        startedAt: status?.startedAt,
        rssMb: status?.rssMb,
      },
      versions: { node: process.version, transpiler: TRANSPILER_VERSION, abi: HOST_ABI_VERSION, protocol: RUNNER_PROTOCOL_VERSION },
      artifacts: this.artifacts.size,
      activeInvocations: this.active,
      openCircuits: [...this.artifacts.values()].filter(a => a.circuitUntil > now).map(a => a.handle),
      integrity: this.runnerClient().integrity(),
    };
  }

  /** runner 是否已拉起（sandbox 未启用或尚未准备制品时为 false） */
  runnerStarted(): boolean {
    return !!this.runner && this.runner.isRunning();
  }

  setBridgeHandler(hostAppId: string, handler: SandboxBridgeHandler | undefined): void {
    if (handler) this.handlers.set(hostAppId, handler);
    else this.handlers.delete(hostAppId);
  }

  // ── 制品 ──

  async prepareArtifact(hostAppId: string, raw: SandboxArtifactInput): Promise<SandboxArtifact> {
    const settings = this.ensureEnabled();
    const { bytes: rawBytes, ...rest } = (raw ?? {}) as SandboxArtifactInput;
    const parsed = sandboxArtifactInputSchema.safeParse(rest);
    if (!parsed.success) throw new SandboxError('PLUGIN_ARTIFACT_INVALID', `invalid artifact: ${issues(parsed.error)}`);
    const input = parsed.data;
    const bytes = toBytes(rawBytes);
    const base = { appId: input.appId, version: input.version, artifactId: input.artifactId, digest: input.digest };
    if (bytes.length > settings.maxArtifactMb * 1048576) {
      await this.audit(hostAppId, 'sandbox_prepare_rejected', { ...base, code: 'PLUGIN_ARTIFACT_TOO_LARGE', sizeBytes: bytes.length });
      throw new SandboxError('PLUGIN_ARTIFACT_TOO_LARGE', `artifact exceeds ${settings.maxArtifactMb} MB`);
    }
    await this.assertHosted(hostAppId, input.appId, input.mode);
    const actual = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (actual !== input.digest) {
      await this.audit(hostAppId, 'sandbox_prepare_rejected', { ...base, code: 'PLUGIN_DIGEST_MISMATCH', actualDigest: actual });
      throw new SandboxError('PLUGIN_DIGEST_MISMATCH', `artifact bytes have digest ${actual}, declared ${input.digest}`);
    }
    if (input.mode === 'pure' && ((input.capabilities?.length ?? 0) > 0 || (input.http?.length ?? 0) > 0)) {
      throw new SandboxError('PLUGIN_ARTIFACT_INVALID', 'pure artifacts cannot request capabilities or http operations');
    }
    // 不启动 runner：组件结构在主台进程中先核对（未知 import 在这里就被拒绝）
    const problem = checkComponent(bytes, input.mode);
    if (problem) {
      await this.audit(hostAppId, 'sandbox_prepare_rejected', { ...base, code: problem.code, imports: problem.imports ?? [] });
      throw new SandboxError(problem.code, problem.message, problem.imports ? { imports: problem.imports } : undefined);
    }
    const key = [hostAppId, input.appId, input.version, input.artifactId, input.digest].join('|');
    const existing = [...this.artifacts.values()].find(a => a.key === key && !a.disposing);
    if (existing) return this.view(existing);
    if (this.artifacts.size >= settings.maxArtifacts) {
      throw new SandboxError('PLUGIN_BUSY', `the platform already holds ${settings.maxArtifacts} artifacts`);
    }
    const limits: Required<SandboxLimits> = {
      memoryMb: Math.min(input.limits?.memoryMb ?? settings.defaultMemoryMb, 4096),
      cpuMs: input.limits?.cpuMs ?? settings.defaultCpuMs,
      timeoutMs: input.limits?.timeoutMs ?? settings.defaultTimeoutMs,
      maxBridgeCalls: input.limits?.maxBridgeCalls ?? settings.defaultMaxBridgeCalls,
      maxOutputBytes: input.limits?.maxOutputBytes ?? settings.defaultMaxOutputBytes,
    };
    const validators = new Map<string, { input?: ValidateFunction; output?: ValidateFunction }>();
    for (const [entry, schemas] of Object.entries(input.entries)) {
      try {
        validators.set(entry, {
          input: schemas.inputSchema ? this.ajv.compile(schemas.inputSchema) : undefined,
          output: schemas.outputSchema ? this.ajv.compile(schemas.outputSchema) : undefined,
        });
      } catch (err: any) {
        throw new SandboxError('PLUGIN_ARTIFACT_INVALID', `entry ${entry} has an invalid schema: ${err?.message ?? err}`);
      }
    }
    const record: ArtifactRecord = {
      handle: `sbx_${randomUUID()}`,
      hostAppId,
      appId: input.appId,
      version: input.version,
      artifactId: input.artifactId,
      digest: input.digest,
      mode: input.mode,
      abi: HOST_ABI_VERSION,
      entries: Object.keys(input.entries),
      capabilities: [...new Set(input.capabilities ?? [])],
      http: dedupeHttp(input.http ?? []),
      limits,
      imports: [],
      sizeBytes: bytes.length,
      preparedAt: new Date().toISOString(),
      circuitOpenUntil: null,
      bytes,
      validators,
      inflight: 0,
      disposing: false,
      consecutiveFailures: 0,
      circuitUntil: 0,
      memoryBytes: limits.memoryMb * 1048576,
      key,
    };
    let prepared: PrepareResult;
    this.preparing++;
    try {
      prepared = await this.runnerClient().request<PrepareResult>(RUNNER_METHODS.prepare, {
        handle: record.handle, bytes, mode: record.mode, memoryBytes: record.memoryBytes,
      }, { timeoutMs: 120_000 });
    } catch (err: any) {
      const code = this.codeOf(err, 'PLUGIN_ARTIFACT_INVALID');
      await this.audit(hostAppId, 'sandbox_prepare_rejected', { ...base, code, message: String(err?.message ?? err).slice(0, 300) });
      throw err instanceof SandboxError ? err : new SandboxError(code, String(err?.message ?? err).replace(/^[A-Z_]+: /, '').slice(0, 500));
    } finally {
      this.preparing--;
    }
    record.imports = prepared.imports;
    this.artifacts.set(record.handle, record);
    await this.audit(hostAppId, 'sandbox_prepare', {
      ...base, handle: record.handle, mode: record.mode, sizeBytes: bytes.length, imports: prepared.imports,
      capabilities: record.capabilities, http: record.http, limits, prepareMs: prepared.prepareMs,
    });
    return this.view(record);
  }

  listArtifacts(hostAppId: string, appId?: string): SandboxArtifact[] {
    return [...this.artifacts.values()]
      .filter(a => a.hostAppId === hostAppId && (!appId || a.appId === appId) && !a.disposing)
      .map(a => this.view(a));
  }

  async disposeArtifact(hostAppId: string, handle: string): Promise<void> {
    const record = this.artifacts.get(handle);
    if (!record || record.hostAppId !== hostAppId) throw new SandboxError('PLUGIN_ARTIFACT_NOT_FOUND', `artifact ${handle} not found`);
    await this.dispose(record, 'dispose');
  }

  async disposeVersion(hostAppId: string, appId: string, version: string): Promise<{ disposed: number }> {
    // 宿主自己的命名空间（企业套件 47 T-A-06：发布前试运行与插件测试）：只有它自己准备的 pure 制品，直接放行
    if (appId !== hostAppId) await this.assertHosted(hostAppId, appId);
    const targets = [...this.artifacts.values()].filter(a => a.hostAppId === hostAppId && a.appId === appId && a.version === version);
    for (const record of targets) await this.dispose(record, 'dispose_version');
    return { disposed: targets.length };
  }

  /** 平台钩子：宿主或托管应用停用、卸载时回收与它有关的全部制品（不做调用方检查） */
  async disposeForApp(appId: string, reason: string): Promise<number> {
    const targets = [...this.artifacts.values()].filter(a => a.appId === appId || a.hostAppId === appId);
    for (const record of targets) await this.dispose(record, `app_${reason}`);
    if (this.handlers.has(appId)) this.handlers.delete(appId);
    return targets.length;
  }

  // ── 调用 ──

  async invoke(hostAppId: string, handle: string, raw: SandboxInvokeRequest): Promise<SandboxInvokeResult> {
    const settings = this.ensureEnabled();
    const record = this.artifacts.get(handle);
    // 不属于调用方的句柄与不存在的句柄同样处理（不泄露其他宿主的制品）
    if (!record || record.hostAppId !== hostAppId) throw new SandboxError('PLUGIN_ARTIFACT_NOT_FOUND', `artifact ${handle} not found`);
    if (record.disposing) throw new SandboxError('PLUGIN_ARTIFACT_DISPOSED', `artifact ${handle} is being disposed`);
    const parsed = sandboxInvokeRequestSchema.safeParse(raw ?? {});
    if (!parsed.success) throw new SandboxError('PLUGIN_INPUT_INVALID', `invalid invoke request: ${issues(parsed.error)}`);
    const req = parsed.data;
    const validators = record.validators.get(req.entry);
    if (!validators) throw new SandboxError('PLUGIN_ENTRY_UNKNOWN', `entry ${req.entry} is not declared by artifact ${record.artifactId}`);
    if (validators.input && !validators.input(req.input)) {
      throw new SandboxError('PLUGIN_INPUT_INVALID', `input does not match the schema: ${this.ajv.errorsText(validators.input.errors, { separator: '; ' })}`);
    }
    if (req.userId && !(await loadActiveUser(this.db, req.userId))) {
      throw new SandboxError('FORBIDDEN', `user ${req.userId} does not exist or is disabled`);
    }
    const idemKey = req.idempotencyKey ? `${record.handle}|${req.entry}|${req.idempotencyKey}` : undefined;
    if (idemKey) {
      this.sweepIdempotency();
      const hit = this.idempotency.get(idemKey);
      if (hit?.result) return { ...hit.result, deduplicated: true };
      if (hit?.pending) return { ...(await hit.pending), deduplicated: true };
    }
    const run = this.runOnce(settings, record, req);
    if (!idemKey) return run;
    const entry: { expiresAt: number; result?: Outcome; pending?: Promise<Outcome> } = { expiresAt: Date.now() + IDEMPOTENCY_TTL_MS, pending: run };
    this.idempotency.set(idemKey, entry);
    try {
      const result = await run;
      // 只缓存确定的结果；运行时暂不可用、排队已满、熔断等可以重试的结果不缓存
      if (result.ok || result.error.code === 'PLUGIN_ERROR' || result.error.code === 'PLUGIN_OUTPUT_INVALID') {
        entry.result = result;
        entry.pending = undefined;
      } else {
        this.idempotency.delete(idemKey);
      }
      return result;
    } catch (err) {
      this.idempotency.delete(idemKey);
      throw err;
    }
  }

  private async runOnce(settings: SandboxSettings, record: ArtifactRecord, req: ReturnType<typeof sandboxInvokeRequestSchema.parse>): Promise<Outcome> {
    const started = Date.now();
    const cpuMs = Math.min(req.cpuMs ?? record.limits.cpuMs, record.limits.cpuMs);
    const timeoutMs = Math.min(req.timeoutMs ?? record.limits.timeoutMs, record.limits.timeoutMs);
    const fail = (code: SandboxErrorCode, message: string, extra: Partial<{ cpuMs: number; wallMs: number; bridgeCalls: number; pluginCode: string }> = {}): Outcome => ({
      ok: false,
      error: { code, message, ...(extra.pluginCode ? { pluginCode: extra.pluginCode } : {}) },
      wallMs: extra.wallMs ?? Date.now() - started,
      cpuMs: extra.cpuMs ?? 0,
      bridgeCalls: extra.bridgeCalls ?? 0,
    });
    if (record.circuitUntil > Date.now()) {
      const result = fail('PLUGIN_CIRCUIT_OPEN', `artifact ${record.artifactId} failed ${settings.circuitThreshold} times in a row; retry after ${new Date(record.circuitUntil).toISOString()}`);
      await this.auditInvoke(record, req, result);
      return result;
    }
    if (!(await this.acquire(settings))) {
      return fail('PLUGIN_BUSY', `more than ${settings.maxQueue} invocations are waiting`);
    }
    record.inflight++;
    const sessionId = `call_${randomUUID()}`;
    this.calls.set(sessionId, record);
    let result: Outcome;
    try {
      if (record.mode === 'bridged') {
        this.bridge.open({
          sessionId,
          artifact: record,
          entry: req.entry,
          userId: req.userId,
          context: req.context,
          idempotencyKey: req.idempotencyKey,
          policy: req.bridgePolicy,
          maxBridgeCalls: record.limits.maxBridgeCalls,
          // 墙钟由 runner 从插件开始执行时计时并终止插件；这里的截止时间只是兜底，
          // 留出排队与拉起 Worker 的时间，避免插件还没超时、会话已先失效
          deadline: Date.now() + timeoutMs + SESSION_GRACE_MS,
        });
      }
      const params = {
        call: sessionId,
        handle: record.handle,
        pool: `${record.hostAppId}|${record.appId}`,
        entry: req.entry,
        input: JSON.stringify(req.input === undefined ? null : req.input),
        cpuMs,
        timeoutMs,
        maxOutputBytes: record.limits.maxOutputBytes,
        maxBridgeReplyBytes: 1048576,
      };
      let outcome: InvokeOutcome | undefined;
      let retriedExit = false;
      let reprepared = false;
      for (;;) {
        try {
          outcome = await this.runnerClient().request<InvokeOutcome>(RUNNER_METHODS.invoke, params, { timeoutMs: timeoutMs + 5_000 });
        } catch (err: any) {
          const code = this.codeOf(err, 'PLUGIN_RUNTIME_UNAVAILABLE');
          if (code === 'PLUGIN_RUNTIME_EXITED' && req.idempotent && !retriedExit) {
            // 只对声明可安全重做的调用自动重试一次：等 runner 重启并重新准备制品
            retriedExit = true;
            await this.waitForRunner(15_000);
            continue;
          }
          outcome = { ok: false, code, message: String(err?.message ?? err).replace(/^[A-Z_]+: /, '').slice(0, 300), cpuMs: 0, wallMs: Date.now() - started };
        }
        if (!outcome.ok && outcome.code === 'PLUGIN_ARTIFACT_NOT_FOUND' && !reprepared) {
          // runner 重启后制品尚未重新准备：补准备一次再调用
          reprepared = true;
          await this.reprepare(record).catch(() => undefined);
          continue;
        }
        break;
      }
      const stats = record.mode === 'bridged' ? this.bridge.close(sessionId) : { total: 0, calls: {}, denied: 0, http: 0 };
      result = this.finish(record, req.entry, outcome!, stats.total);
      this.trackCircuit(settings, record, result);
      await this.auditInvoke(record, req, result, stats);
    } finally {
      record.inflight--;
      this.calls.delete(sessionId);
      this.release();
    }
    return result;
  }

  private finish(record: ArtifactRecord, entry: string, outcome: InvokeOutcome, bridgeCalls: number): Outcome {
    const stats = { wallMs: outcome.wallMs, cpuMs: outcome.cpuMs, bridgeCalls };
    if (!outcome.ok) {
      return {
        ok: false,
        error: {
          code: outcome.code as SandboxErrorCode,
          message: redactLogText(outcome.message),
          ...(outcome.pluginCode ? { pluginCode: outcome.pluginCode } : {}),
        },
        ...stats,
      };
    }
    let output: unknown;
    try {
      output = JSON.parse(outcome.output);
    } catch {
      return { ok: false, error: { code: 'PLUGIN_OUTPUT_INVALID', message: 'plugin output is not JSON text' }, ...stats };
    }
    const validate = record.validators.get(entry)?.output;
    if (validate && !validate(output)) {
      return { ok: false, error: { code: 'PLUGIN_OUTPUT_INVALID', message: `output does not match the schema: ${this.ajv.errorsText(validate.errors, { separator: '; ' })}` }, ...stats };
    }
    return { ok: true, output, ...stats };
  }

  private trackCircuit(settings: SandboxSettings, record: ArtifactRecord, result: Outcome): void {
    if (result.ok) {
      record.consecutiveFailures = 0;
      return;
    }
    if (!RUNTIME_FAILURES.has(result.error.code)) return;
    record.consecutiveFailures++;
    if (record.consecutiveFailures >= settings.circuitThreshold) {
      record.circuitUntil = Date.now() + settings.circuitCooldownMs;
      record.consecutiveFailures = 0;
      this.logger.warn(`artifact ${record.artifactId} (${record.appId}) circuit opened after ${settings.circuitThreshold} failures`);
    }
  }

  // ── runner ──

  private runnerClient(): SandboxRunnerClient {
    if (!this.runner) {
      this.runner = new SandboxRunnerClient({
        maxInstances: () => this.settings().maxInstances,
        runnerMemoryMb: () => this.settings().runnerMemoryMb,
        runnerPath: () => this.settings().runnerPath,
        onBridge: (method, params) => (method === 'call' ? this.bridge.call(params) : this.bridge.http(params)),
        onLog: p => this.pluginLog(p),
        onEvent: (event, detail) => this.runnerEvent(event, detail),
        onRestarted: () => this.reprepareAll(),
        log: (level, message) => (level === 'error' ? this.logger.error(message) : level === 'warn' ? this.logger.warn(message) : this.logger.log(message)),
        probeReadPaths: () => this.isolationProbePaths(),
      });
    }
    return this.runner;
  }

  /** runner 拉起后自检这些路径都不可读：主台配置（含模型密钥）、工作区、用户目录 */
  private isolationProbePaths(): string[] {
    const configDir = path.join(process.cwd(), 'config');
    const workspace = String(this.appConfig?.getSystemConfig()?.workspaceRoot ?? './workspace');
    return [
      configDir,
      path.join(configDir, 'system.json'),
      path.join(configDir, 'models.json'),
      path.resolve(process.cwd(), workspace),
      os.homedir(),
    ];
  }

  private async waitForRunner(ms: number): Promise<void> {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      try {
        await this.runnerClient().ensureStarted();
        return;
      } catch {
        await new Promise(r => setTimeout(r, 250));
      }
    }
  }

  private async reprepare(record: ArtifactRecord): Promise<void> {
    await this.runnerClient().request(RUNNER_METHODS.prepare, {
      handle: record.handle, bytes: record.bytes, mode: record.mode, memoryBytes: record.memoryBytes,
    }, { timeoutMs: 120_000 });
  }

  private async reprepareAll(): Promise<void> {
    for (const record of this.artifacts.values()) {
      if (record.disposing) continue;
      try {
        await this.reprepare(record);
      } catch (err: any) {
        this.logger.error(`re-prepare ${record.artifactId} (${record.appId}) after runner restart failed: ${err?.message ?? err}`);
      }
    }
  }

  private runnerEvent(event: string, detail: Record<string, unknown>): void {
    if (event === 'started' || event === 'stopped') {
      this.logger.log(`sandbox runner ${event} ${JSON.stringify(detail)}`);
      return;
    }
    // 退出、重启、挂死等记入每个持有制品的宿主的审计
    const hosts = new Set([...this.artifacts.values()].map(a => a.hostAppId));
    for (const host of hosts) void this.audit(host, 'sandbox_runtime', { event, ...detail });
    this.logger.warn(`sandbox runner ${event} ${JSON.stringify(detail)}`);
  }

  /** 插件日志写入托管应用的日志（与应用后端日志同一出口），过滤疑似密钥 */
  private pluginLog(p: { call?: string; level?: number; message?: string }): void {
    const record = typeof p.call === 'string' ? this.calls.get(p.call) : undefined;
    if (!record) return;
    const text = redactLogText(String(p.message ?? '')).slice(0, 2000);
    const level = (p.level ?? 1) >= 3 ? 'error' : (p.level ?? 1) === 2 ? 'warn' : 'log';
    try {
      this.moduleRef.get(AppLogService, { strict: false })?.append(record.appId, level, `[plugin ${record.artifactId}] ${text}`);
    } catch {
      this.logger.log(`[plugin ${record.appId}/${record.artifactId}] ${text}`);
    }
  }

  private async dispose(record: ArtifactRecord, reason: string): Promise<void> {
    if (!this.artifacts.has(record.handle)) return;
    record.disposing = true;
    const deadline = Date.now() + DRAIN_TIMEOUT_MS;
    while (record.inflight > 0 && Date.now() < deadline) await new Promise(r => setTimeout(r, 50));
    this.artifacts.delete(record.handle);
    for (const key of [...this.idempotency.keys()]) if (key.startsWith(`${record.handle}|`)) this.idempotency.delete(key);
    if (this.runner?.isRunning()) {
      await this.runner.request(RUNNER_METHODS.dispose, { handle: record.handle }, { timeoutMs: 10_000 }).catch(() => undefined);
    }
    record.bytes = new Uint8Array(0);
    await this.audit(record.hostAppId, 'sandbox_dispose', {
      handle: record.handle, appId: record.appId, version: record.version, artifactId: record.artifactId, digest: record.digest,
      reason, drained: record.inflight === 0,
    });
    // 没有制品、没有进行中的准备与调用时停掉 runner（下次准备时再拉起；停用 sandbox 后也不再常驻）
    if (this.artifacts.size === 0 && this.preparing === 0 && this.active === 0 && this.runner?.isRunning()) {
      await this.runner.stop('idle').catch(() => undefined);
    }
  }

  // ── 并发 ──

  private acquire(settings: SandboxSettings): Promise<boolean> {
    if (this.active < settings.maxInstances) {
      this.active++;
      return Promise.resolve(true);
    }
    if (this.queue.length >= settings.maxQueue) return Promise.resolve(false);
    return new Promise(resolve => this.queue.push(() => { this.active++; resolve(true); }));
  }

  private release(): void {
    this.active--;
    const next = this.queue.shift();
    if (next) next();
  }

  // ── 辅助 ──

  /**
   * 托管检查：制品的应用号须是 tags 含 hosted-by:{宿主} 的托管应用。
   * 例外（企业套件 47 T-A-06）：宿主以自己的应用号准备 pure 制品（没有 import、能力与 HTTP，只做计算），用于还没有发布（没有壳包）的应用的
   * 试运行与插件测试；bridged 制品仍须是托管应用（能力桥按应用号与版本路由）。
   */
  private async assertHosted(hostAppId: string, appId: string, mode?: string): Promise<void> {
    if (appId === hostAppId && mode === 'pure') return;
    const registry = this.moduleRef.get(AppRegistryService, { strict: false });
    const app = await registry.findOne(appId);
    const tags = app?.manifest?.tags ?? [];
    if (!app || !tags.includes(`${HOSTED_BY_TAG_PREFIX}${hostAppId}`)) {
      throw new SandboxError('FORBIDDEN', `App ${appId} is not hosted by ${hostAppId}`);
    }
  }

  private codeOf(err: any, fallback: SandboxErrorCode): SandboxErrorCode {
    if (err instanceof SandboxError) return err.code;
    if (err?.code === APP_PROCESS_EXITED) return 'PLUGIN_RUNTIME_EXITED';
    if (err?.code === 'RPC_TIMEOUT') return 'PLUGIN_TIMEOUT';
    const code = typeof err?.code === 'string' ? err.code : '';
    return /^(PLUGIN|SANDBOX)_[A-Z_]+$/.test(code) ? (code as SandboxErrorCode) : fallback;
  }

  private view(r: ArtifactRecord): SandboxArtifact {
    return {
      handle: r.handle, hostAppId: r.hostAppId, appId: r.appId, version: r.version, artifactId: r.artifactId,
      digest: r.digest, mode: r.mode, abi: r.abi, entries: [...r.entries], capabilities: [...r.capabilities],
      http: r.http.map(h => ({ ...h })), limits: { ...r.limits }, imports: [...r.imports], sizeBytes: r.sizeBytes,
      preparedAt: r.preparedAt, circuitOpenUntil: r.circuitUntil > Date.now() ? new Date(r.circuitUntil).toISOString() : null,
    };
  }

  private sweepIdempotency(): void {
    const now = Date.now();
    for (const [k, v] of this.idempotency) if (v.expiresAt <= now && !v.pending) this.idempotency.delete(k);
    while (this.idempotency.size > IDEMPOTENCY_MAX) {
      const first = this.idempotency.keys().next().value as string | undefined;
      if (!first) break;
      this.idempotency.delete(first);
    }
  }

  private async auditInvoke(record: ArtifactRecord, req: { entry: string; userId?: string; idempotencyKey?: string }, result: Outcome, bridge?: { calls: Record<string, number>; denied: number; http: number; total: number }): Promise<void> {
    await this.audit(record.hostAppId, 'sandbox_invoke', {
      handle: record.handle, appId: record.appId, version: record.version, artifactId: record.artifactId, digest: record.digest,
      entry: req.entry, userId: req.userId ?? null, idempotent: !!req.idempotencyKey,
      ok: result.ok, code: result.ok ? null : result.error.code,
      wallMs: result.wallMs, cpuMs: result.cpuMs,
      bridge: bridge ? { total: bridge.total, calls: bridge.calls, denied: bridge.denied, http: bridge.http } : undefined,
    });
  }

  private async audit(hostAppId: string, action: AuditAction, detail: Record<string, unknown>): Promise<void> {
    try {
      await this.moduleRef.get(AppAuditService, { strict: false })?.log(hostAppId, action, null, redactDetail(detail));
    } catch (err: any) {
      this.logger.warn(`sandbox audit ${action} failed: ${err?.message ?? err}`);
    }
  }

  async onModuleDestroy(): Promise<void> {
    await this.runner?.stop('shutdown').catch(() => undefined);
  }
}

/** 审计中的文字字段同样过滤疑似密钥（AppAuditService 另按键名遮蔽） */
function redactDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) out[k] = typeof v === 'string' ? redactLogText(v) : v;
  return out;
}

function dedupeHttp(list: HttpOperationRef[]): HttpOperationRef[] {
  const seen = new Set<string>();
  return list.filter(h => {
    const key = `${h.connectionId}/${h.operationId}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
