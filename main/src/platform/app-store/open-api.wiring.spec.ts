/**
 * MC19 应用开放接口（企业套件 64 T-O-01）：接线部分 —— manifest 校验、迁移 057、凭据令牌只能调用开放接口的路由、
 * 不按 IP 限流、凭据主体、invoke 的放行与审计（凭据的存取与换取令牌见 services/app-open-api.pg.spec.ts）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { ForbiddenException, HttpException } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AppValidatorService } from './validators/app-validator.service';
import { JwtAuthGuard } from '../auth/jwt-auth.guard';
import { OPEN_API_ROUTE_KEY } from '../auth/open-api-route.decorator';
import { AppThrottlerGuard } from '../auth/app-throttler.guard';
import { UserService, readOpenCredentialClaim, signOpenApiToken } from '../../user/user.service';
import { InvocationContextFactory } from './runtime/invocation-context.factory';
import { AppStoreController } from './app-store.controller';
import { AppOpenApiService } from './services/app-open-api.service';
import { AppServicePrincipalService } from './services/app-service-principal.service';

const CLAIM = { id: '11111111-2222-4333-8444-555555555555', appId: 'io.jzai.esuite', scopeRef: 'apw1b7k' };
const openToken = () => signOpenApiToken({ userId: 'int-1', email: 'jzc_x@integration.local', username: '集成：ERP', roleId: 'user', permissions: ['chat:use'], credential: CLAIM, expiresInSeconds: 60 });

async function validatorCodes(manifest: unknown): Promise<string[]> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-openapi-'));
  try {
    fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'dist', 'index.js'), 'class OpenProbe { static forApp() { return {}; } }\nexports.OpenProbe = OpenProbe;\n');
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
    const report = await new AppValidatorService().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
    return report.criticals.map(r => r.code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const baseManifest = (openApi?: unknown) => ({
  manifestVersion: '1.0', appId: 'com.acme.open', shortName: 'open-probe', nsPrefix: 'op', name: { zh: '开放接口探针' }, version: '1.0.0',
  backend: { entry: 'dist/index.js', module: 'OpenProbe', controllers: [{ class: 'Entity', handlers: ['Entity.list', 'Entity.save', 'Api.describe'] }] },
  ...(openApi !== undefined ? { openApi } : {}),
});

describe('manifest openApi（MC19）', () => {
  it('开放的 handler 与 describeHandler 须是已声明的 handler，describeHandler 须在开放的 handler 中', async () => {
    expect(await validatorCodes(baseManifest({ handlers: ['Entity.list', 'Api.describe'], describeHandler: 'Api.describe' }))).toEqual([]);
    expect(await validatorCodes(baseManifest())).toEqual([]);
    expect(await validatorCodes(baseManifest({ handlers: ['Entity.remove'] }))).toEqual(['OPEN_API_HANDLER_UNKNOWN']);
    expect(await validatorCodes(baseManifest({ handlers: ['constructor'] }))).toEqual(['OPEN_API_HANDLER_UNKNOWN']);
    expect(await validatorCodes(baseManifest({ handlers: ['Entity.list'], describeHandler: 'Api.describe' }))).toEqual(['OPEN_API_HANDLER_UNKNOWN']);
  });
});

describe('迁移 057（MC19）', () => {
  const sql = fs.readFileSync(path.join(__dirname, '../../db/migrations/057_open_api.sql'), 'utf-8');
  it('可重复执行：只用 IF NOT EXISTS；密钥只存摘要；集成账号的标记；删除用户时凭据随之删除', () => {
    expect(sql).toMatch(/ALTER TABLE jz_users ADD COLUMN IF NOT EXISTS is_integration BOOLEAN NOT NULL DEFAULT FALSE/);
    expect(sql).toMatch(/CREATE TABLE IF NOT EXISTS jz_app_open_credentials/);
    expect(sql).toMatch(/secret_hash\s+TEXT NOT NULL/);
    expect(sql).not.toMatch(/\bsecret\s+TEXT/);
    expect(sql).toMatch(/REFERENCES jz_users\(id\) ON DELETE CASCADE/);
    expect(sql).not.toMatch(/CREATE TABLE (?!IF NOT EXISTS)/);
    expect(sql).not.toMatch(/CREATE INDEX (?!IF NOT EXISTS)/);
  });
});

describe('凭据令牌（MC19）', () => {
  const users = Object.create(UserService.prototype) as UserService;
  const guardFor = (open: boolean) => {
    const reflector = { getAllAndOverride: jest.fn((key: string) => (key === OPEN_API_ROUTE_KEY ? open : false)) } as unknown as Reflector;
    return new JwtAuthGuard(reflector, users);
  };
  const ctx = (headers: Record<string, string>) => {
    const request: any = { headers, query: {} };
    return { request, context: { getHandler: () => () => undefined, getClass: () => class X {}, getType: () => 'http', switchToHttp: () => ({ getRequest: () => request }) } as any };
  };

  it('令牌带凭据：readOpenCredentialClaim 与 verifyToken 都取得凭据；普通令牌没有', () => {
    expect(readOpenCredentialClaim(openToken())).toEqual(CLAIM);
    expect((users.verifyToken(openToken()) as any).openCredential).toEqual(CLAIM);
    const normal = users.signAccessToken({ id: 'u1', email: 'u1@x', username: 'u1', role_id: 'user' });
    expect(readOpenCredentialClaim(normal)).toBeNull();
    expect((users.verifyToken(normal) as any).openCredential).toBeUndefined();
    expect(readOpenCredentialClaim(`${openToken()}x`)).toBeNull();
  });

  it('凭据令牌只能调用标注了 @OpenApiRoute 的路由，其他路由 403；普通令牌不受影响', () => {
    const a = ctx({ authorization: `Bearer ${openToken()}` });
    expect(() => guardFor(false).canActivate(a.context)).toThrow(ForbiddenException);
    expect(guardFor(true).canActivate(a.context)).toBe(true);
    expect(a.request.user.openCredential).toEqual(CLAIM);
    const b = ctx({ authorization: `Bearer ${users.signAccessToken({ id: 'u1', email: 'u1@x', username: 'u1', role_id: 'user' })}` });
    expect(guardFor(false).canActivate(b.context)).toBe(true);
  });

  it('全局限流跳过签名有效的凭据令牌（按凭据限流），伪造的照常按 IP 计', async () => {
    const guard = Object.create(AppThrottlerGuard.prototype) as any;
    const parentSkip = jest.spyOn(Object.getPrototypeOf(AppThrottlerGuard.prototype), 'shouldSkip').mockResolvedValue(false);
    try {
      expect(await guard.shouldSkip(ctx({ authorization: `Bearer ${openToken()}` }).context)).toBe(true);
      expect(await guard.shouldSkip(ctx({ authorization: `Bearer ${openToken()}x` }).context)).toBe(false);
      expect(await guard.shouldSkip(ctx({}).context)).toBe(false);
    } finally {
      parentSkip.mockRestore();
    }
  });

  it('凭据主体：delegated、带 credentialId 与子范围、不带主台的角色权限；连接通道不再按委派记录解析', async () => {
    const p = new InvocationContextFactory().fromRequest({ user: { ...users.verifyToken(openToken()), role: { id: 'admin', permissions: ['sys:admin'] } } }, 'app-controller:io.jzai.esuite')!;
    expect(p).toEqual(expect.objectContaining({ type: 'delegated', principalId: `open:${CLAIM.id}`, userId: 'int-1', credentialId: CLAIM.id, credentialScopeRef: 'apw1b7k', delegatedBy: `credential:${CLAIM.id}` }));
    expect(p.permissions).toEqual([]);
    expect(p.roleIds).toEqual(['admin']);
    const sp = Object.create(AppServicePrincipalService.prototype) as AppServicePrincipalService;
    await expect(sp.assertActiveForApp('io.jzai.esuite', p)).resolves.toBe(p);
  });
});

describe('invoke 的凭据调用（MC19）', () => {
  function setup(openApi: Partial<AppOpenApiService> | undefined) {
    const run = jest.fn().mockResolvedValue({ ok: true });
    const registry = { findOne: jest.fn().mockResolvedValue({ appId: 'io.jzai.esuite', status: 'active', manifest: { backend: { controllers: [{ handlers: ['Entity.list', 'Entity.remove'] }] }, openApi: { handlers: ['Entity.list'] } } }) };
    const grants = { getRequiredHandlerPermission: jest.fn().mockResolvedValue('es:use'), hasPermissionForPrincipal: jest.fn().mockResolvedValue(true), hasAppAccessForPrincipal: jest.fn() };
    const loader = { getModuleRef: jest.fn().mockReturnValue({ controllers: { Entity: { list: run, remove: run } } }) };
    const c = new AppStoreController(
      registry as any, {} as any, {} as any, {} as any, grants as any, { log: jest.fn() } as any, {} as any, {} as any, {} as any, {} as any, {} as any,
      { isDraining: jest.fn().mockReturnValue(false) } as any, loader as any, {} as any, new InvocationContextFactory(),
      { createClient: jest.fn() } as any, { isDegraded: jest.fn().mockReturnValue({ degraded: false }) } as any, { get: jest.fn() } as any, {} as any,
      undefined, openApi as AppOpenApiService | undefined,
    );
    return { c, run, grants };
  }
  const users = Object.create(UserService.prototype) as UserService;
  const req = (headers: Record<string, string> = {}) => ({ user: { ...users.verifyToken(openToken()), role: { id: 'admin', permissions: ['sys:admin'] } }, res: { setHeader: jest.fn() }, headers });

  it('放行后以集成账号调用，按应用授权判定（不按 sys:admin 直通），写审计与限流响应头', async () => {
    const openApi = { authorizeInvoke: jest.fn().mockResolvedValue({ limit: 600, remaining: 599, userId: 'int-1' }), logInvoke: jest.fn().mockResolvedValue(undefined) };
    const { c, run, grants } = setup(openApi);
    const r = req();
    await expect(c.invokeHandler('io.jzai.esuite', 'Entity.list', { input: {} }, r)).resolves.toEqual({ ok: true });
    expect(openApi.authorizeInvoke).toHaveBeenCalledWith(CLAIM, 'io.jzai.esuite', expect.objectContaining({ openApi: { handlers: ['Entity.list'] } }), 'Entity.list');
    expect(grants.hasPermissionForPrincipal).toHaveBeenCalledWith('io.jzai.esuite', 'es:use', expect.objectContaining({ credentialId: CLAIM.id, userId: 'int-1' }));
    expect(run).toHaveBeenCalledWith({ input: {} }, expect.objectContaining({ principal: expect.objectContaining({ credentialId: CLAIM.id, credentialScopeRef: 'apw1b7k' }) }));
    expect(openApi.logInvoke).toHaveBeenCalledWith('io.jzai.esuite', CLAIM, 'int-1', 'Entity.list', 200, expect.any(Number), expect.any(String));
    expect(r.res.setHeader).toHaveBeenCalledWith('X-RateLimit-Limit', '600');
    expect(r.res.setHeader).toHaveBeenCalledWith('X-RateLimit-Remaining', '599');
  });

  it('集成账号没有应用授权时 403；应用拒绝时审计记应用的状态码', async () => {
    const openApi = { authorizeInvoke: jest.fn().mockResolvedValue({ limit: 600, remaining: 1, userId: 'int-1' }), logInvoke: jest.fn().mockResolvedValue(undefined) };
    const s1 = setup(openApi);
    s1.grants.hasPermissionForPrincipal.mockResolvedValue(false);
    await expect(s1.c.invokeHandler('io.jzai.esuite', 'Entity.list', {}, req())).rejects.toBeInstanceOf(ForbiddenException);
    expect(s1.run).not.toHaveBeenCalled();
    const s2 = setup(openApi);
    s2.run.mockRejectedValue(new HttpException({ code: 'FORBIDDEN' }, 403));
    await expect(s2.c.invokeHandler('io.jzai.esuite', 'Entity.list', {}, req())).rejects.toBeInstanceOf(HttpException);
    expect(openApi.logInvoke).toHaveBeenLastCalledWith('io.jzai.esuite', CLAIM, 'int-1', 'Entity.list', 403, expect.any(Number), expect.any(String));
  });

  it('放行不通过（未开放、吊销、超限）时不转发；没有开放接口服务时凭据调用一律 403', async () => {
    const openApi = { authorizeInvoke: jest.fn().mockRejectedValue(new ForbiddenException('接口 Entity.remove 没有对外开放')), logInvoke: jest.fn() };
    const s = setup(openApi);
    await expect(s.c.invokeHandler('io.jzai.esuite', 'Entity.remove', {}, req())).rejects.toThrow('没有对外开放');
    expect(s.run).not.toHaveBeenCalled();
    const none = setup(undefined);
    await expect(none.c.invokeHandler('io.jzai.esuite', 'Entity.list', {}, req())).rejects.toBeInstanceOf(ForbiddenException);
    expect(none.run).not.toHaveBeenCalled();
  });
});
