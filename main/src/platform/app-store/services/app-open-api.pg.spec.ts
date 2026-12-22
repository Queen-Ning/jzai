/**
 * MC19 应用开放接口（企业套件 64 T-O-01）：AppOpenApiService 在真实 PostgreSQL 上验证 —— 新建凭据（新建或绑定集成账号）、
 * client credentials 换取令牌（JSON 与 HTTP Basic、错误的密钥、吊销、过期、集成账号停用）、轮换后旧密钥在有效期内可用、
 * invoke 的放行（应用相符、开放的 handler、吊销即时生效、每分钟上限）与集成账号不能登录。
 * 只在设置 OPEN_API_TEST_DATABASE_URL 时运行：在该库中建一个临时 schema（最小的 jz_users、jz_roles），执行两次 057 迁移，结束后删除整个 schema。
 */
import * as fs from 'fs';
import * as path from 'path';
import { Pool, PoolClient } from 'pg';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { AppOpenApiService, OpenApiTokenError } from './app-open-api.service';
import { UserService, readOpenCredentialClaim } from '../../../user/user.service';

const DB_URL = process.env.OPEN_API_TEST_DATABASE_URL;
const suite = DB_URL ? describe : describe.skip;
const MIGRATION = fs.readFileSync(path.join(__dirname, '../../../db/migrations/057_open_api.sql'), 'utf-8');
const APP = 'io.jzai.esuite';
const manifest = { appId: APP, openApi: { handlers: ['Entity.list', 'Api.describe'] } } as any;

suite('AppOpenApiService on PostgreSQL（MC19 / T-O-01）', () => {
  jest.setTimeout(30_000);
  const schema = `openapi_test_${Date.now().toString(36)}_${Math.floor(Math.random() * 1e6)}`;
  let pool: Pool;
  let db: any;
  let svc: AppOpenApiService;
  const audit = { log: jest.fn().mockResolvedValue(undefined) };
  const registry = { findOne: jest.fn(async (id: string) => (id === APP ? { appId: APP, manifest } : id === 'com.closed' ? { appId: id, manifest: {} } : null)) };

  beforeAll(async () => {
    const admin = new Pool({ connectionString: DB_URL, max: 1 });
    await admin.query(`CREATE SCHEMA ${schema}`);
    await admin.end();
    pool = new Pool({ connectionString: DB_URL, max: 4, options: `-c search_path=${schema}` });
    await pool.query(`CREATE TABLE jz_users (id TEXT PRIMARY KEY, name TEXT, username TEXT, email TEXT UNIQUE NOT NULL, password TEXT NOT NULL,
      role_id TEXT DEFAULT 'user', status TEXT DEFAULT 'active', created_at TIMESTAMPTZ DEFAULT now(), last_login_at TIMESTAMPTZ, password_changed BOOLEAN NOT NULL DEFAULT FALSE)`);
    await pool.query(`CREATE TABLE jz_roles (id TEXT PRIMARY KEY, name TEXT, description TEXT, permissions TEXT[], is_system BOOLEAN DEFAULT FALSE)`);
    await pool.query(`INSERT INTO jz_roles (id, name, permissions) VALUES ('user', '普通用户', ARRAY['chat:use','nav:apps']), ('admin', '管理员', ARRAY['sys:admin'])`);
    await pool.query(`INSERT INTO jz_users (id, name, username, email, password) VALUES ('u-normal', '张三', 'zs', 'zs@x', 'x')`);
    await pool.query(MIGRATION);
    await pool.query(MIGRATION);
    db = {
      query: (text: string, params?: unknown[]) => pool.query(text, params as any[]),
      transaction: async <T>(fn: (c: PoolClient) => Promise<T>): Promise<T> => {
        const client = await pool.connect();
        try {
          await client.query('BEGIN');
          const result = await fn(client);
          await client.query('COMMIT');
          return result;
        } catch (err) {
          await client.query('ROLLBACK');
          throw err;
        } finally {
          client.release();
        }
      },
    };
    svc = new AppOpenApiService(db, registry as any, audit as any);
  });

  afterAll(async () => {
    await pool?.end();
    const admin = new Pool({ connectionString: DB_URL, max: 1 });
    await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
    await admin.end();
  });

  const token = (clientId: string, secret: string) => svc.issueToken({ grant_type: 'client_credentials', client_id: clientId, client_secret: secret });

  it('新建凭据：新建集成账号（不能登录），密钥只返回一次、只存摘要；令牌带凭据，1 小时', async () => {
    const { credential, clientSecret } = await svc.create(APP, { name: 'ERP 对接', scopeRef: 'apw1b7k' }, 'admin');
    expect(credential).toEqual(expect.objectContaining({ appId: APP, scopeRef: 'apw1b7k', name: 'ERP 对接', status: 'active', rateLimit: 600, userName: '集成：ERP 对接', secretPrefix: clientSecret.slice(0, 8) }));
    expect(credential.clientId).toMatch(/^jzc_[0-9a-f]{24}$/);
    expect(clientSecret).toMatch(/^jzs_/);
    const { rows } = await pool.query('SELECT secret_hash, user_id FROM jz_app_open_credentials WHERE id = $1', [credential.id]);
    expect(rows[0].secret_hash).not.toContain(clientSecret);
    const { rows: u } = await pool.query('SELECT is_integration, role_id FROM jz_users WHERE id = $1', [rows[0].user_id]);
    expect(u[0]).toEqual({ is_integration: true, role_id: 'user' });
    expect(JSON.stringify(credential)).not.toContain(clientSecret);
    const t = await token(credential.clientId, clientSecret);
    expect(t).toEqual(expect.objectContaining({ token_type: 'Bearer', expires_in: 3600, scope: `${APP}:apw1b7k` }));
    expect(readOpenCredentialClaim(t.access_token)).toEqual({ id: credential.id, appId: APP, scopeRef: 'apw1b7k' });
    expect(audit.log).toHaveBeenCalledWith(APP, 'open_api_credential_create', 'admin', expect.objectContaining({ credentialId: credential.id }));
    // HTTP Basic
    const basic = `Basic ${Buffer.from(`${credential.clientId}:${clientSecret}`).toString('base64')}`;
    await expect(svc.issueToken({ grant_type: 'client_credentials' }, basic)).resolves.toEqual(expect.objectContaining({ token_type: 'Bearer' }));
    // 集成账号不能用密码登录
    const users = new UserService(db, { isAvailable: false } as any);
    await expect(users.login(`${credential.clientId}@integration.local`, 'whatever')).rejects.toThrow('集成账号不能登录');
    expect((await svc.list(APP, { scopeRef: 'apw1b7k' })).map(c => c.id)).toEqual([credential.id]);
    expect(await svc.list(APP, { scopeRef: 'other' })).toEqual([]);
  });

  it('换取令牌的错误：grant_type、缺参数、错误的密钥、不存在的凭据（OAuth 错误体）', async () => {
    const { credential } = await svc.create(APP, { name: '错误用例' }, null);
    const err = async (p: Promise<unknown>) => {
      const e = await p.catch(x => x);
      expect(e).toBeInstanceOf(OpenApiTokenError);
      return [(e as HttpException).getStatus(), ((e as HttpException).getResponse() as any).error];
    };
    expect(await err(svc.issueToken({ grant_type: 'password', client_id: credential.clientId, client_secret: 'x' }))).toEqual([400, 'unsupported_grant_type']);
    expect(await err(svc.issueToken({ grant_type: 'client_credentials', client_id: credential.clientId }))).toEqual([400, 'invalid_request']);
    expect(await err(token(credential.clientId, 'jzs_wrong'))).toEqual([401, 'invalid_client']);
    expect(await err(token('jzc_000000000000000000000000', 'jzs_x'))).toEqual([401, 'invalid_client']);
  });

  it('绑定已有的集成账号；不能绑定可登录的用户；没有声明开放接口的应用不能建凭据；参数校验', async () => {
    const a = await svc.create(APP, { name: '甲' }, null);
    const b = await svc.create(APP, { name: '乙', userId: a.credential.userId }, null);
    expect(b.credential.userId).toBe(a.credential.userId);
    await expect(svc.create(APP, { name: '丙', userId: 'u-normal' }, null)).rejects.toThrow('只能绑定集成账号');
    await expect(svc.create('com.closed', { name: '丁' }, null)).rejects.toThrow('没有声明开放接口');
    await expect(svc.create(APP, { name: '' }, null)).rejects.toThrow('凭据名称');
    await expect(svc.create(APP, { name: '戊', rateLimit: 0 }, null)).rejects.toThrow('rateLimit');
    await expect(svc.create(APP, { name: '己', expiresAt: '2000-01-01T00:00:00Z' }, null)).rejects.toThrow('晚于现在');
  });

  it('invoke 的放行：开放的 handler、应用相符；吊销即时生效；集成账号停用后不能换取令牌', async () => {
    const { credential, clientSecret } = await svc.create(APP, { name: '放行' }, null);
    const claim = { id: credential.id, appId: APP, scopeRef: null };
    await expect(svc.authorizeInvoke(claim, APP, manifest, 'Entity.list')).resolves.toEqual({ limit: 600, remaining: 599, userId: credential.userId });
    await expect(svc.authorizeInvoke(claim, APP, manifest, 'Entity.remove')).rejects.toThrow('没有对外开放');
    await expect(svc.authorizeInvoke(claim, 'com.other', manifest, 'Entity.list')).rejects.toBeInstanceOf(ForbiddenException);
    expect(audit.log).toHaveBeenCalledWith(APP, 'open_api_denied', null, expect.objectContaining({ credentialId: credential.id, reason: 'not_open' }));
    const revoked = await svc.revoke(APP, credential.id, 'admin');
    expect(revoked.status).toBe('revoked');
    await expect(svc.authorizeInvoke(claim, APP, manifest, 'Entity.list')).rejects.toThrow('已吊销或已过期');
    await expect(token(credential.clientId, clientSecret)).rejects.toThrow('凭据已吊销');
    // 停用集成账号
    const c2 = await svc.create(APP, { name: '停用' }, null);
    await pool.query("UPDATE jz_users SET status = 'disabled' WHERE id = $1", [c2.credential.userId]);
    await expect(token(c2.credential.clientId, c2.clientSecret)).rejects.toThrow('集成账号不可用');
    await expect(svc.authorizeInvoke({ id: c2.credential.id, appId: APP, scopeRef: null }, APP, manifest, 'Entity.list')).rejects.toThrow('已吊销或已过期');
  });

  it('每分钟上限：超过时 429（RATE_LIMITED，带重试秒数）', async () => {
    const { credential } = await svc.create(APP, { name: '限流', rateLimit: 2 }, null);
    const claim = { id: credential.id, appId: APP, scopeRef: null };
    await svc.authorizeInvoke(claim, APP, manifest, 'Entity.list');
    await svc.authorizeInvoke(claim, APP, manifest, 'Entity.list');
    const e = await svc.authorizeInvoke(claim, APP, manifest, 'Entity.list').catch(x => x);
    expect(e).toBeInstanceOf(HttpException);
    expect(e.getStatus()).toBe(429);
    expect(e.getResponse()).toEqual(expect.objectContaining({ code: 'RATE_LIMITED', details: { retryAfterSec: expect.any(Number) } }));
  });

  it('轮换：新密钥可用，旧密钥在有效期内可用、到期后不可用；过期的凭据', async () => {
    const { credential, clientSecret: oldSecret } = await svc.create(APP, { name: '轮换' }, null);
    const rotated = await svc.rotate(APP, credential.id, 'admin', 1);
    expect(rotated.clientSecret).not.toBe(oldSecret);
    expect(rotated.credential.previousExpiresAt).not.toBeNull();
    await expect(token(credential.clientId, rotated.clientSecret)).resolves.toEqual(expect.objectContaining({ token_type: 'Bearer' }));
    await expect(token(credential.clientId, oldSecret)).resolves.toEqual(expect.objectContaining({ token_type: 'Bearer' }));
    await pool.query("UPDATE jz_app_open_credentials SET previous_expires_at = now() - interval '1 second' WHERE id = $1", [credential.id]);
    await expect(token(credential.clientId, oldSecret)).rejects.toThrow('凭据无效');
    // 过期：令牌的有效期不超过凭据的截止时间；截止之后不能换取
    const soon = new Date(Date.now() + 120_000).toISOString();
    const e = await svc.create(APP, { name: '将过期', expiresAt: soon }, null);
    const t = await token(e.credential.clientId, e.clientSecret);
    expect(t.expires_in).toBeLessThanOrEqual(120);
    await pool.query("UPDATE jz_app_open_credentials SET expires_at = now() - interval '1 second' WHERE id = $1", [e.credential.id]);
    await expect(token(e.credential.clientId, e.clientSecret)).rejects.toThrow('凭据已过期');
    expect((await svc.get(APP, e.credential.id)).status).toBe('expired');
  });
});
