import { ForbiddenException, HttpException, HttpStatus, Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import * as bcrypt from 'bcryptjs';
import * as crypto from 'crypto';
import { DbService } from '../../../db/db.service';
import { signOpenApiToken } from '../../../user/user.service';
import type { AppManifest } from '../validators/manifest.schema';
import { AppAuditService } from './app-audit.service';
import { AppRegistryService } from './app-registry.service';
import {
  OPEN_API_TOKEN_TTL_SEC, type OpenCredentialClaim,
} from './open-api.types';

export * from './open-api.types';

/** 默认每分钟调用上限（按凭据） */
export const OPEN_API_DEFAULT_RATE = 600;
/** 轮换后旧密钥的默认有效时长（小时） */
export const OPEN_API_ROTATE_GRACE_HOURS = 24;
/** 凭据状态的缓存（毫秒）：吊销最迟在这么久之后对已签发的令牌生效 */
const CREDENTIAL_CACHE_MS = 15_000;
const CLIENT_ID_RE = /^jzc_[0-9a-f]{24}$/;
const NAME_MAX = 100;
const SCOPE_REF_RE = /^[A-Za-z0-9_.:-]{1,100}$/;

export interface OpenCredentialInfo {
  id: string;
  appId: string;
  scopeRef: string | null;
  name: string;
  clientId: string;
  /** 密钥的前几位（便于辨认，不能用于调用） */
  secretPrefix: string;
  userId: string;
  userName: string | null;
  rateLimit: number;
  status: 'active' | 'revoked' | 'expired';
  expiresAt: string | null;
  createdBy: string | null;
  createdAt: string;
  rotatedAt: string | null;
  /** 轮换后旧密钥的截止时间（之前仍可换取令牌） */
  previousExpiresAt: string | null;
  revokedAt: string | null;
  lastUsedAt: string | null;
}

export interface OpenCredentialCreateInput {
  name: string;
  scopeRef?: string | null;
  /** 已有的集成账号；不给时新建一个（名称为「集成：{凭据名称}」） */
  userId?: string;
  expiresAt?: string | null;
  rateLimit?: number;
}

export interface OpenCredentialSecret {
  credential: OpenCredentialInfo;
  /** 只在新建与轮换时返回一次 */
  clientSecret: string;
}

export interface OpenTokenResult {
  access_token: string;
  token_type: 'Bearer';
  expires_in: number;
  /** 凭据可调用的应用（与子范围） */
  scope: string;
}

/** OAuth 2.0 的错误体（RFC 6749 §5.2） */
export class OpenApiTokenError extends HttpException {
  constructor(error: 'invalid_request' | 'invalid_client' | 'unsupported_grant_type', description: string) {
    super({ error, error_description: description }, error === 'invalid_client' ? HttpStatus.UNAUTHORIZED : HttpStatus.BAD_REQUEST);
    this.message = description;
  }
}

interface CredentialRow {
  id: string;
  app_id: string;
  scope_ref: string | null;
  name: string;
  client_id: string;
  secret_hash: string;
  secret_prefix: string;
  previous_secret_hash: string | null;
  previous_expires_at: Date | null;
  user_id: string;
  user_name?: string | null;
  rate_limit: number;
  status: 'active' | 'revoked';
  expires_at: Date | null;
  created_by: string | null;
  created_at: Date;
  rotated_at: Date | null;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}
const iso = (d: Date | null | undefined) => (d ? new Date(d).toISOString() : null);

/** manifest.openApi.handlers：凭据调用可以使用的 handler */
export function openApiHandlers(manifest: AppManifest | undefined | null): string[] {
  return manifest?.openApi?.handlers ?? [];
}

/**
 * 应用开放接口（MC19）：凭据的新建、轮换、吊销与列表；client credentials 换取令牌；
 * invoke 时核对凭据仍有效、应用相符、handler 在 manifest.openApi.handlers 中，并按凭据限流。
 * 凭据只能调用它所属的应用；身份为绑定的集成账号（jz_users.is_integration），权限照常按见智的应用授权判定。
 */
@Injectable()
export class AppOpenApiService {
  private readonly logger = new Logger(AppOpenApiService.name);
  private readonly cache = new Map<string, { row: CredentialRow; at: number }>();
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(
    private readonly db: DbService,
    private readonly registry: AppRegistryService,
    private readonly audit: AppAuditService,
  ) {}

  // ── 凭据管理 ──

  async list(appId: string, opts: { scopeRef?: string | null } = {}): Promise<OpenCredentialInfo[]> {
    const params: unknown[] = [appId];
    let where = 'c.app_id = $1';
    if (opts.scopeRef === null) where += ' AND c.scope_ref IS NULL';
    else if (opts.scopeRef !== undefined) {
      params.push(opts.scopeRef);
      where += ' AND c.scope_ref = $2';
    }
    const { rows } = await this.db.query(
      `SELECT c.*, u.name AS user_name FROM jz_app_open_credentials c LEFT JOIN jz_users u ON u.id = c.user_id
       WHERE ${where} ORDER BY c.created_at DESC LIMIT 500`,
      params,
    );
    return rows.map((r: CredentialRow) => this.info(r));
  }

  async create(appId: string, input: OpenCredentialCreateInput, actorId: string | null): Promise<OpenCredentialSecret> {
    await this.requireOpenApp(appId);
    const name = String(input?.name ?? '').trim();
    if (!name || name.length > NAME_MAX) throw new BadRequestException(`凭据名称须为 1 至 ${NAME_MAX} 个字符`);
    const scopeRef = input.scopeRef ?? null;
    if (scopeRef !== null && !SCOPE_REF_RE.test(scopeRef)) throw new BadRequestException('scopeRef 只能包含字母、数字与 _ . : -，最多 100 个字符');
    const rateLimit = input.rateLimit ?? OPEN_API_DEFAULT_RATE;
    if (!Number.isInteger(rateLimit) || rateLimit < 1 || rateLimit > 100000) throw new BadRequestException('rateLimit 须为 1 至 100000 的整数（每分钟）');
    const expiresAt = this.parseExpiry(input.expiresAt);
    const clientId = `jzc_${crypto.randomBytes(12).toString('hex')}`;
    const secret = this.newSecret();
    const row = await this.db.transaction(async client => {
      let userId = input.userId;
      if (userId) {
        const { rows } = await client.query('SELECT id, status, is_integration FROM jz_users WHERE id = $1', [userId]);
        if (!rows[0]) throw new BadRequestException('集成账号不存在');
        if (!rows[0].is_integration) throw new BadRequestException('只能绑定集成账号（不能绑定可登录的用户）');
        if (rows[0].status === 'disabled') throw new BadRequestException('集成账号已停用');
      } else {
        userId = crypto.randomUUID();
        const accountName = `集成：${name}`.slice(0, NAME_MAX);
        // 随机密码：集成账号不能用密码登录（login 另有拒绝），密码只为满足列约束
        const hash = await bcrypt.hash(crypto.randomBytes(24).toString('base64url'), 10);
        await client.query(
          `INSERT INTO jz_users (id, name, username, email, password, role_id, password_changed, is_integration)
           VALUES ($1, $2, $2, $3, $4, 'user', TRUE, TRUE)`,
          [userId, accountName, `${clientId}@integration.local`, hash],
        );
      }
      const { rows } = await client.query(
        `INSERT INTO jz_app_open_credentials (app_id, scope_ref, name, client_id, secret_hash, secret_prefix, user_id, rate_limit, expires_at, created_by)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
        [appId, scopeRef, name, clientId, sha256(secret), secret.slice(0, 8), userId, rateLimit, expiresAt, actorId],
      );
      return rows[0] as CredentialRow;
    });
    await this.audit.log(appId, 'open_api_credential_create', actorId, { credentialId: row.id, clientId, scopeRef, userId: row.user_id, rateLimit, expiresAt: iso(row.expires_at) });
    return { credential: await this.get(appId, row.id), clientSecret: secret };
  }

  async rotate(appId: string, id: string, actorId: string | null, graceHours = OPEN_API_ROTATE_GRACE_HOURS): Promise<OpenCredentialSecret> {
    const current = await this.row(appId, id);
    if (current.status !== 'active') throw new BadRequestException('已吊销的凭据不能轮换');
    if (!Number.isFinite(graceHours) || graceHours < 0 || graceHours > 720) throw new BadRequestException('旧密钥的有效时长须为 0 至 720 小时');
    const secret = this.newSecret();
    await this.db.query(
      `UPDATE jz_app_open_credentials
       SET previous_secret_hash = secret_hash, previous_expires_at = now() + ($3 || ' hours')::interval,
           secret_hash = $4, secret_prefix = $5, rotated_at = now()
       WHERE id = $1 AND app_id = $2`,
      [id, appId, String(graceHours), sha256(secret), secret.slice(0, 8)],
    );
    this.cache.delete(id);
    await this.audit.log(appId, 'open_api_credential_rotate', actorId, { credentialId: id, graceHours });
    return { credential: await this.get(appId, id), clientSecret: secret };
  }

  async revoke(appId: string, id: string, actorId: string | null): Promise<OpenCredentialInfo> {
    await this.row(appId, id);
    await this.db.query(
      `UPDATE jz_app_open_credentials SET status = 'revoked', revoked_at = COALESCE(revoked_at, now()), revoked_by = COALESCE(revoked_by, $3),
              previous_secret_hash = NULL, previous_expires_at = NULL
       WHERE id = $1 AND app_id = $2`,
      [id, appId, actorId],
    );
    this.cache.delete(id);
    await this.audit.log(appId, 'open_api_credential_revoke', actorId, { credentialId: id });
    return this.get(appId, id);
  }

  async get(appId: string, id: string): Promise<OpenCredentialInfo> {
    const { rows } = await this.db.query(
      `SELECT c.*, u.name AS user_name FROM jz_app_open_credentials c LEFT JOIN jz_users u ON u.id = c.user_id WHERE c.id = $1 AND c.app_id = $2`,
      [id, appId],
    );
    if (!rows[0]) throw new NotFoundException('凭据不存在');
    return this.info(rows[0]);
  }

  // ── 换取令牌 ──

  async issueToken(body: Record<string, unknown> | undefined, authorization?: string): Promise<OpenTokenResult> {
    let clientId = typeof body?.client_id === 'string' ? body.client_id : '';
    let clientSecret = typeof body?.client_secret === 'string' ? body.client_secret : '';
    // RFC 6749 §2.3.1：也接受 HTTP Basic
    if ((!clientId || !clientSecret) && authorization?.startsWith('Basic ')) {
      const raw = Buffer.from(authorization.slice(6), 'base64').toString('utf8');
      const i = raw.indexOf(':');
      if (i > 0) {
        clientId = decodeURIComponent(raw.slice(0, i));
        clientSecret = decodeURIComponent(raw.slice(i + 1));
      }
    }
    const grant = typeof body?.grant_type === 'string' ? body.grant_type : '';
    if (grant !== 'client_credentials') throw new OpenApiTokenError('unsupported_grant_type', 'grant_type 须为 client_credentials');
    if (!clientId || !clientSecret) throw new OpenApiTokenError('invalid_request', '须给出 client_id 与 client_secret');
    if (!CLIENT_ID_RE.test(clientId)) throw new OpenApiTokenError('invalid_client', '凭据无效');
    const { rows } = await this.db.query(
      `SELECT c.*, u.status AS user_status, u.is_integration, u.email AS user_email, u.username AS user_username, u.role_id AS user_role
       FROM jz_app_open_credentials c JOIN jz_users u ON u.id = c.user_id WHERE c.client_id = $1`,
      [clientId],
    );
    const r = rows[0];
    const hash = sha256(clientSecret);
    const secretOk = r && (sameHash(hash, r.secret_hash) || (r.previous_secret_hash && r.previous_expires_at && new Date(r.previous_expires_at).getTime() > Date.now() && sameHash(hash, r.previous_secret_hash)));
    if (!r || !secretOk) {
      if (r) await this.audit.log(r.app_id, 'open_api_token', null, { credentialId: r.id, ok: false, reason: 'bad_secret' });
      throw new OpenApiTokenError('invalid_client', '凭据无效');
    }
    const problem = r.status !== 'active' ? 'revoked' : r.expires_at && new Date(r.expires_at).getTime() <= Date.now() ? 'expired' : !r.is_integration ? 'not_integration' : r.user_status === 'disabled' ? 'account_disabled' : null;
    if (problem) {
      await this.audit.log(r.app_id, 'open_api_token', null, { credentialId: r.id, ok: false, reason: problem });
      throw new OpenApiTokenError('invalid_client', problem === 'revoked' ? '凭据已吊销' : problem === 'expired' ? '凭据已过期' : '集成账号不可用');
    }
    const { rows: roles } = await this.db.query('SELECT permissions FROM jz_roles WHERE id = $1', [r.user_role]);
    const ttl = r.expires_at ? Math.max(1, Math.min(OPEN_API_TOKEN_TTL_SEC, Math.floor((new Date(r.expires_at).getTime() - Date.now()) / 1000))) : OPEN_API_TOKEN_TTL_SEC;
    const claim: OpenCredentialClaim = { id: r.id, appId: r.app_id, scopeRef: r.scope_ref ?? null };
    const token = signOpenApiToken({ userId: r.user_id, email: r.user_email, username: r.user_username, roleId: r.user_role, permissions: roles[0]?.permissions ?? [], credential: claim, expiresInSeconds: ttl });
    await this.db.query('UPDATE jz_app_open_credentials SET last_used_at = now() WHERE id = $1', [r.id]);
    await this.audit.log(r.app_id, 'open_api_token', r.user_id, { credentialId: r.id, ok: true, expiresIn: ttl });
    return { access_token: token, token_type: 'Bearer', expires_in: ttl, scope: r.scope_ref ? `${r.app_id}:${r.scope_ref}` : r.app_id };
  }

  // ── invoke ──

  /**
   * 凭据调用的放行：凭据仍有效（吊销与过期在 15 秒内生效）、令牌属于这个应用、handler 在 manifest.openApi.handlers 中、
   * 没有超过每分钟的调用上限（429）。返回本分钟的上限与剩余次数（响应头）。
   */
  async authorizeInvoke(claim: OpenCredentialClaim, appId: string, manifest: AppManifest | undefined, handler: string): Promise<{ limit: number; remaining: number; userId: string }> {
    if (claim.appId !== appId) {
      await this.denied(appId, claim, handler, 'other_app');
      throw new ForbiddenException(`访问凭据只能调用应用 ${claim.appId}`);
    }
    const row = await this.activeRow(claim.id);
    if (!row) {
      await this.denied(appId, claim, handler, 'inactive');
      throw new ForbiddenException('访问凭据已吊销或已过期');
    }
    if (!openApiHandlers(manifest).includes(handler)) {
      await this.denied(appId, claim, handler, 'not_open');
      throw new ForbiddenException(`接口 ${handler} 没有对外开放`);
    }
    const now = Date.now();
    const w = this.windows.get(row.id);
    const win = !w || now - w.start >= 60_000 ? { start: now, count: 0 } : w;
    win.count++;
    this.windows.set(row.id, win);
    if (win.count > row.rate_limit) {
      if (win.count === row.rate_limit + 1) await this.denied(appId, claim, handler, 'rate_limited');
      throw new HttpException({ statusCode: 429, code: 'RATE_LIMITED', message: `超过每分钟 ${row.rate_limit} 次的调用上限，请稍后再试`, details: { retryAfterSec: Math.ceil((win.start + 60_000 - now) / 1000) } }, HttpStatus.TOO_MANY_REQUESTS);
    }
    return { limit: row.rate_limit, remaining: Math.max(0, row.rate_limit - win.count), userId: row.user_id };
  }

  /** 凭据调用的审计（只记 handler、结果与耗时，不记请求体） */
  async logInvoke(appId: string, claim: OpenCredentialClaim, userId: string | undefined, handler: string, status: number, ms: number, requestId?: string): Promise<void> {
    await this.audit.log(appId, 'open_api_invoke', userId ?? null, { credentialId: claim.id, scopeRef: claim.scopeRef, handler, status, ms, requestId: requestId ?? null });
  }

  // ── 内部 ──

  private async denied(appId: string, claim: OpenCredentialClaim, handler: string, reason: string) {
    await this.audit.log(appId, 'open_api_denied', null, { credentialId: claim.id, handler, reason });
  }

  private async activeRow(id: string): Promise<CredentialRow | null> {
    const hit = this.cache.get(id);
    let row = hit && Date.now() - hit.at < CREDENTIAL_CACHE_MS ? hit.row : null;
    if (!row) {
      const { rows } = await this.db.query(
        `SELECT c.* FROM jz_app_open_credentials c JOIN jz_users u ON u.id = c.user_id
         WHERE c.id = $1 AND u.status <> 'disabled' AND u.is_integration`,
        [id],
      );
      if (!rows[0]) {
        this.cache.delete(id);
        return null;
      }
      row = rows[0] as CredentialRow;
      this.cache.set(id, { row, at: Date.now() });
    }
    if (row.status !== 'active') return null;
    if (row.expires_at && new Date(row.expires_at).getTime() <= Date.now()) return null;
    return row;
  }

  private async row(appId: string, id: string): Promise<CredentialRow> {
    if (!/^[0-9a-f-]{36}$/i.test(id)) throw new NotFoundException('凭据不存在');
    const { rows } = await this.db.query('SELECT * FROM jz_app_open_credentials WHERE id = $1 AND app_id = $2', [id, appId]);
    if (!rows[0]) throw new NotFoundException('凭据不存在');
    return rows[0];
  }

  private async requireOpenApp(appId: string): Promise<void> {
    const app = await this.registry.findOne(appId);
    if (!app) throw new NotFoundException(`App ${appId} not found`);
    if (!openApiHandlers(app.manifest).length) throw new BadRequestException(`应用 ${appId} 没有声明开放接口（manifest.openApi.handlers）`);
  }

  private parseExpiry(v: string | null | undefined): Date | null {
    if (v === undefined || v === null || v === '') return null;
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw new BadRequestException('expiresAt 须为 ISO 时间');
    if (d.getTime() <= Date.now()) throw new BadRequestException('expiresAt 须晚于现在');
    return d;
  }

  private newSecret(): string {
    return `jzs_${crypto.randomBytes(32).toString('base64url')}`;
  }

  private info(r: CredentialRow): OpenCredentialInfo {
    const expired = r.status === 'active' && r.expires_at && new Date(r.expires_at).getTime() <= Date.now();
    return {
      id: r.id,
      appId: r.app_id,
      scopeRef: r.scope_ref ?? null,
      name: r.name,
      clientId: r.client_id,
      secretPrefix: r.secret_prefix,
      userId: r.user_id,
      userName: r.user_name ?? null,
      rateLimit: r.rate_limit,
      status: expired ? 'expired' : r.status,
      expiresAt: iso(r.expires_at),
      createdBy: r.created_by,
      createdAt: iso(r.created_at)!,
      rotatedAt: iso(r.rotated_at),
      previousExpiresAt: r.previous_expires_at && new Date(r.previous_expires_at).getTime() > Date.now() ? iso(r.previous_expires_at) : null,
      revokedAt: iso(r.revoked_at),
      lastUsedAt: iso(r.last_used_at),
    };
  }
}
