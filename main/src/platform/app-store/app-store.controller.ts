import {
  Controller, Get, Put, Post, Delete, Param, Body, Query,
  UseGuards, HttpCode, HttpStatus, HttpException, UploadedFile,
  UseInterceptors, Res, Req, BadRequestException, NotFoundException,
  ForbiddenException, Logger, Sse, MessageEvent, Optional,
} from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { RequireAdmin } from '../authz/require-permission.decorator';
import { Observable } from 'rxjs';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { AppRegistryService } from './services/app-registry.service';
import { AppInstallService, ORPHANED_DATABASE_RESOURCES_ERROR } from './services/app-install.service';
import { APP_CONFIG_ARTIFACT_PERMISSION, AppActivationService } from './services/app-activation.service';
import { AppUninstallService } from './services/app-uninstall.service';
import { AppUpgradeService } from './services/app-upgrade.service';
import {
  AppGrantService, GRANT_LEVELS, GRANT_TARGET_TYPES, GrantLevel, GrantTargetType,
} from './services/app-grant.service';
import { ROLE_GRANT_COPY_MODES, type RoleGrantCopyMode } from './services/role-app-grants';
import { Audit } from '../../common/audit.interceptor';
import { AppMcpExposeService } from './services/app-mcp-expose.service';
import { AppAuditService } from './services/app-audit.service';
import { AppStagingService } from './services/app-staging.service';
import { AppInstallOperationService } from './services/app-install-operation.service';
import { AppInstanceService } from './services/app-instance.service';
import { AppAssetService } from './services/app-asset.service';
import { AppCredentialService } from './services/app-credential.service';
import { AppLicenseService } from './services/app-license.service';
import { licenseStateOf } from './services/app-license-runtime.service';
import {
  HANDLER_FORMAT, assertAppCallable, assertHandlerDeclared, buildInvocation, getHandlerFunction,
} from './runtime/handler-invocation';
import { DynamicModuleLoader } from './runtime/dynamic-module.loader';
import { CompanionServiceManager } from './runtime/companion-service.manager';
import { AppLogService, AppLogEntry } from './services/app-log.service';
import { AppConnectionBindingService } from './services/app-connection-binding.service';
import { InvocationContextFactory } from './runtime/invocation-context.factory';
import { parseManifestCapabilities } from './services/app-capability.service';
import { ToolBridgeService } from '../../agent/tool-bridge/tool-bridge.service';
import { Public } from '../auth/public.decorator';
import { OpenApiRoute } from '../auth/open-api-route.decorator';
import { AppOpenApiService, type OpenCredentialClaim } from './services/app-open-api.service';
import { diskStorage } from 'multer';
import { isFirstPartyAppId } from './first-party';
import { DOWNLOAD_TOKEN_FORMAT, downloadHeaders, parseDownloadResult } from './runtime/app-download';

@Controller('api/app-store')
export class AppStoreController {
  private readonly logger = new Logger(AppStoreController.name);

  constructor(
    private readonly registry: AppRegistryService,
    private readonly install: AppInstallService,
    private readonly uninstall: AppUninstallService,
    private readonly upgrade: AppUpgradeService,
    private readonly grants: AppGrantService,
    private readonly audit: AppAuditService,
    private readonly staging: AppStagingService,
    private readonly operations: AppInstallOperationService,
    private readonly instances: AppInstanceService,
    private readonly assets: AppAssetService,
    private readonly credentials: AppCredentialService,
    private readonly activation: AppActivationService,
    private readonly loader: DynamicModuleLoader,
    private readonly appLogs: AppLogService,
    private readonly invocationContexts: InvocationContextFactory,
    private readonly connectionBindings: AppConnectionBindingService,
    private readonly companions: CompanionServiceManager,
    private readonly moduleRef: ModuleRef,
    private readonly mcpExpose: AppMcpExposeService,
    // MC11：离线许可证导入（spec 直构不传时导入接口返回 404）
    @Optional() private readonly appLicenses?: AppLicenseService,
    // MC19：应用开放接口（spec 直构不传时凭据调用一律 403）
    @Optional() private readonly openApi?: AppOpenApiService,
  ) {}

  // ------------------------------------------------------------------
  // App listing & detail
  // ------------------------------------------------------------------

  @Get('apps')
  async listApps() {
    const apps = await this.registry.findAll();
    return apps.map(app => ({
      ...app,
      config: this.credentials.maskConfig(app.config ?? {}, app.manifest),
    }));
  }

  @Get('apps/:appId')
  async getApp(@Param('appId') appId: string, @Req() req: any) {
    const app = await this.registry.findOne(appId);
    if (!app) throw new NotFoundException(`App ${appId} not found`);
    return {
      ...app,
      // secret 字段只回报是否已配置
      config: this.credentials.maskConfig(app.config ?? {}, app.manifest),
      // manifest 中的署名与描述提升为顶层字段，供详情页直接展示
      author: app.manifest?.author ?? null,
      description: app.manifest?.description?.zh ?? app.manifest?.description?.en ?? null,
      capabilities: parseManifestCapabilities(app.manifest),
      usage: this.readUsage(app.installDir, app.version, req),
    };
  }

  /**
   * 读取包根目录的 USAGE.md（可选），将占位符替换为实际地址后返回。
   * 支持的占位符：
   *   {{BASE_URL}} — 实例地址（按当前请求的来源推导，用户浏览器可直接拷贝使用）
   *   {{MCP_URL}}  — 开发 MCP 端点（BASE_URL + /api/dev/mcp）
   *   {{APP_ID}} / {{VERSION}}
   */
  private readUsage(installDir: string | undefined, version: string, req: any): string | null {
    if (!installDir) return null;
    const usagePath = path.join(installDir, 'USAGE.md');
    if (!fs.existsSync(usagePath)) return null;
    try {
      const proto = (req.headers['x-forwarded-proto'] as string) ?? req.protocol ?? 'http';
      const host = req.headers['x-forwarded-host'] ?? req.headers.host ?? 'localhost:8899';
      const baseUrl = `${proto}://${host}`;
      const raw = fs.readFileSync(usagePath, 'utf-8');
      const appId = req.params?.appId ?? '';
      return raw
        .replaceAll('{{BASE_URL}}', baseUrl)
        .replaceAll('{{MCP_URL}}', `${baseUrl}/api/dev/mcp`)
        .replaceAll('{{APP_ID}}', appId)
        .replaceAll('{{VERSION}}', version);
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------------
  // Stage (validate before confirming install)
  // ------------------------------------------------------------------

  @Post('stage')
  @HttpCode(HttpStatus.ACCEPTED)
  @UseInterceptors(FileInterceptor('package', { storage: jzappDiskStorage() }))
  async stagePackage(@UploadedFile() file: Express.Multer.File, @Req() req: any) {
    // multer 先于鉴权落盘，鉴权失败须清理临时文件
    try {
      this.requireAdmin(req);
    } catch (err) {
      if (file?.path) fs.rmSync(file.path, { force: true });
      throw err;
    }
    if (!file) throw new BadRequestException('No package file uploaded');
    return this.staging.start(file.path);
  }

  @Get('stage/:stageId')
  getStageStatus(@Param('stageId') stageId: string, @Req() req: any) {
    this.requireAdmin(req);
    return this.operations.get(stageId);
  }

  // ------------------------------------------------------------------
  // Install
  // ------------------------------------------------------------------

  @Post('apps')
  @HttpCode(HttpStatus.ACCEPTED)
  async installApp(@Body() body: {
    stageId?: string;
    config?: Record<string, unknown>;
    purgeOrphanedData?: boolean;
  }, @Req() req: any) {
    this.requireAdmin(req);
    if (!body?.stageId) throw new BadRequestException('stageId is required');
    const config = body.config && typeof body.config === 'object' && !Array.isArray(body.config)
      ? body.config
      : {};
    const purgeOrphanedData = body.purgeOrphanedData === true;
    const stageDir = this.operations.getInstallStageDir(body.stageId, purgeOrphanedData);
    this.operations.update(body.stageId, 'installing', 50, '正在安装应用…');
    void this.installStagedPackage(body.stageId, stageDir, config, { purgeOrphanedData });
    return this.operations.get(body.stageId);
  }

  private async installStagedPackage(
    stageId: string,
    stageDir: string,
    config: Record<string, unknown>,
    options: { purgeOrphanedData: boolean },
  ): Promise<void> {
    try {
      const integrity = this.operations.getIntegrity(stageId);
      await this.install.installFromStage(stageDir, config, (phase, percent, message) => {
        this.operations.update(stageId, phase, percent, message);
      }, { ...options, ...integrity });
      this.operations.clearStageDir(stageId);
      this.operations.succeed(stageId);
    } catch (err: any) {
      this.logger.error(`App installation failed for stage ${stageId}: ${err.message}`, err.stack);
      const message = this.getInstallFailureMessage(err);
      const canPurgeOrphanedData = this.isOrphanedDatabaseResourcesError(err);
      this.operations.fail(
        stageId,
        message,
        message,
        canPurgeOrphanedData ? 'purge-orphaned-data' : undefined,
      );
      if (!canPurgeOrphanedData) this.operations.clearStageDir(stageId);
    }
  }

  private isOrphanedDatabaseResourcesError(error: unknown): boolean {
    const detail = error instanceof Error ? error.message : '';
    return detail.includes(ORPHANED_DATABASE_RESOURCES_ERROR);
  }

  private isConfigArtifactPermissionError(error: unknown): boolean {
    const detail = error instanceof Error ? error.message : '';
    return detail.includes(APP_CONFIG_ARTIFACT_PERMISSION);
  }

  private getInstallFailureMessage(error: unknown): string {
    const detail = error instanceof Error ? error.message : '';

    if (this.isConfigArtifactPermissionError(error)) {
      return '应用配置目录权限不足。请由管理员清理或修复旧的挂载配置文件后重试。';
    }
    if (this.isOrphanedDatabaseResourcesError(error)) {
      return '发现同名应用的遗留数据库。请确认清除遗留数据后重试；此操作会永久删除旧应用数据。';
    }
    if (/CREATEROLE|permission denied|must be owner/i.test(detail)) {
      return '应用数据库权限不足，请联系管理员授予平台数据库用户创建应用角色和 schema 的权限。';
    }
    if (/Invalid URL|DATABASE_URL|PG_(HOST|PORT|DATABASE)/i.test(detail)) {
      return '平台数据库连接配置无效，请检查数据库主机、端口和数据库名称。';
    }
    if (/ECONNREFUSED|ENOTFOUND|ETIMEDOUT|authentication failed|connection terminated/i.test(detail)) {
      return '无法连接应用数据库，请检查数据库服务、网络和平台数据库凭据。';
    }
    if (/migration|SQLSTATE|syntax error at or near/i.test(detail)) {
      return '应用数据库迁移失败，请检查应用包中的迁移脚本后重新上传。';
    }
    if (/Backend entry not found|Cannot find module|tool provider|activat/i.test(detail)) {
      return '应用后端激活失败，请检查应用包的后端入口和工具配置后重新上传。';
    }
    if (error instanceof BadRequestException) {
      return error.message;
    }
    return '应用安装运行失败，系统已清理本次安装残留。请刷新应用列表后重新上传，或联系管理员查看服务端日志。';
  }

  // ------------------------------------------------------------------
  // Upgrade
  // ------------------------------------------------------------------

  @Post('apps/:appId/upgrade')
  @UseInterceptors(FileInterceptor('package', { storage: jzappDiskStorage() }))
  async upgradeApp(
    @Param('appId') appId: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: any,
  ) {
    // multer 先于鉴权落盘，鉴权失败须清理临时文件
    try {
      this.requireAdmin(req);
    } catch (err) {
      if (file?.path) fs.rmSync(file.path, { force: true });
      throw err;
    }
    if (!file) throw new BadRequestException('No package file uploaded');
    try {
      await this.upgrade.upgrade(appId, file.path);
      return { ok: true };
    } finally {
      fs.rmSync(file.path, { force: true });
    }
  }

  // ------------------------------------------------------------------
  // Uninstall
  // ------------------------------------------------------------------

  @Delete('apps/:appId')
  @HttpCode(HttpStatus.NO_CONTENT)
  async uninstallApp(
    @Param('appId') appId: string,
    @Query('purgeData') purgeData: string | undefined,
    @Req() req: any,
  ) {
    this.requireAdmin(req);
    await this.uninstall.uninstall(appId, { purgeData: purgeData === 'true' });
  }

  // ------------------------------------------------------------------
  // Grants
  // ------------------------------------------------------------------

  @Get('apps/:appId/grants')
  async getGrants(@Param('appId') appId: string, @Req() req: any) {
    this.requireAppPerms(req);
    return this.grants.getGrants(appId);
  }

  /** MC12（T-P-20）：按权限项汇总已授权的用户、角色、部门（设置「应用权限」页） */
  @Get('apps/:appId/grants/summary')
  async getGrantSummary(@Param('appId') appId: string, @Req() req: any) {
    this.requireAppPerms(req);
    return this.grants.listGrantsByTarget(appId);
  }

  /** 写入一条授权（level 为 none 时撤销）；设置「应用权限」页的批量授予逐项调用本接口 */
  @Post('apps/:appId/grants')
  async setGrant(@Param('appId') appId: string, @Body() body: any, @Req() req: any) {
    this.requireAppPerms(req);
    const permissionId = typeof body?.permissionId === 'string' ? body.permissionId : '';
    const targetId = typeof body?.targetId === 'string' ? body.targetId.trim() : '';
    const targetType = body?.targetType as GrantTargetType;
    const level = (body?.level ?? 'user') as GrantLevel;
    if (!permissionId || !targetId) throw new BadRequestException('permissionId 与 targetId 不能为空');
    if (!GRANT_TARGET_TYPES.includes(targetType)) throw new BadRequestException('targetType 只能是 user、role 或 department');
    if (!GRANT_LEVELS.includes(level)) throw new BadRequestException('level 只能是 user、admin 或 none');
    const grant = { appId, permissionId, targetType, targetId, level };
    await this.grants.setGrant(grant);
    await this.audit.log(appId, 'grant_change', req.user?.id ?? null, { permissionId, targetType, targetId, level });
    return { ok: true };
  }

  // ------------------------------------------------------------------
  // T-P-27：按角色授权（设置「角色与权限」→ 应用权限）
  // ------------------------------------------------------------------

  /** 某角色在全部应用上的授权 */
  @Get('roles/:roleId/grants')
  async getRoleGrants(@Param('roleId') roleId: string, @Req() req: any) {
    this.requireAppPerms(req);
    return this.grants.listRoleGrants(roleId);
  }

  /** 把角色在一个应用上的授权设为 permissionIds（增补缺少的、撤销多余的） */
  @Audit('set_role_app_grants', 'role')
  @Put('roles/:roleId/grants/:appId')
  async setRoleGrants(
    @Param('roleId') roleId: string,
    @Param('appId') appId: string,
    @Body() body: any,
    @Req() req: any,
  ) {
    this.requireAppPerms(req);
    const ids = body?.permissionIds;
    if (!Array.isArray(ids) || ids.some((x: unknown) => typeof x !== 'string' || !x)) {
      throw new BadRequestException('permissionIds 必须是权限编号数组');
    }
    const result = await this.grants.setRoleAppPermissions(appId, roleId, ids);
    if (result.added.length > 0 || result.removed.length > 0) {
      await this.audit.log(appId, 'grant_change', req.user?.id ?? null, {
        targetType: 'role', targetId: roleId, added: result.added, removed: result.removed,
      });
    }
    return result;
  }

  /** 从来源角色复制全部应用授权到本角色（mode：merge 合并，replace 覆盖） */
  @Audit('copy_role_app_grants', 'role')
  @Post('roles/:roleId/grants/copy')
  async copyRoleGrants(@Param('roleId') roleId: string, @Body() body: any, @Req() req: any) {
    this.requireAppPerms(req);
    const sourceRoleId = typeof body?.sourceRoleId === 'string' ? body.sourceRoleId : '';
    const mode = (body?.mode ?? 'merge') as RoleGrantCopyMode;
    if (!sourceRoleId) throw new BadRequestException('sourceRoleId 不能为空');
    if (!ROLE_GRANT_COPY_MODES.includes(mode)) throw new BadRequestException('mode 只能是 merge 或 replace');
    return this.grants.copyRoleGrants(sourceRoleId, roleId, mode);
  }

  // ------------------------------------------------------------------
  // P3：MCP 暴露审批（docs/rework-2026H2/design-p3-app-mcp.md §4）
  // ------------------------------------------------------------------

  @RequireAdmin()
  @Get('apps/:appId/mcp-expose')
  async getMcpExpose(@Param('appId') appId: string) {
    const declared = (await this.mcpExpose.listDeclared()).find(d => d.appId === appId);
    return declared ?? { appId, toolIds: [], firstParty: false, allowed: false };
  }

  @RequireAdmin()
  @Put('apps/:appId/mcp-expose')
  async setMcpExpose(
    @Param('appId') appId: string,
    @Body() body: { allowed?: boolean; note?: string },
    @Req() req: any,
  ) {
    if (typeof body?.allowed !== 'boolean') {
      throw new BadRequestException('allowed 必须是布尔值');
    }
    return this.mcpExpose.setAllowed(appId, body.allowed, req.user?.id ?? 'unknown', body.note);
  }

  @RequireAdmin()
  @Get('mcp-expose/declared')
  async listMcpExposeDeclared() {
    return this.mcpExpose.listDeclared();
  }

  // ------------------------------------------------------------------
  // Invoke — 扩展包后端统一调用入口（T2.6）
  // ------------------------------------------------------------------

  /** GET /api/app-store/apps/:appId/services — 伴随服务运行状态（PLAT-016，运维可见性） */
  @Get('apps/:appId/services')
  async listCompanionServices(@Param('appId') appId: string) {
    const app = await this.registry.findOne(appId);
    if (!app) throw new NotFoundException(`App ${appId} not found`);
    const degraded = this.companions.isDegraded(appId);
    return {
      appId,
      degraded: degraded.degraded,
      reason: degraded.reason,
      services: this.companions.listServices(appId),
    };
  }

  /**
   * POST /api/app-store/apps/:appId/invoke/:handler
   *
   * handler 格式 "ClassName.methodName"，必须在 manifest.backend.controllers[].handlers
   * 白名单中声明。鉴权：JWT（全局守卫）+ sys:admin 或应用授权。
   * MC19：凭据令牌（集成账号）另须凭据有效、属于本应用、handler 在 manifest.openApi.handlers 中、没有超过每分钟上限；
   * 不按 sys:admin 直通；每次调用写审计（结果与耗时）。
   * 返回值直接 JSON 序列化。
   */
  @Post('apps/:appId/invoke/:handler')
  @OpenApiRoute()
  async invokeHandler(
    @Param('appId') appId: string,
    @Param('handler') handler: string,
    @Body() body: any,
    @Req() req: any,
  ) {
    // 格式校验（顺带挡掉 constructor/__proto__/toString 等危险路径）
    if (!HANDLER_FORMAT.test(handler)) {
      throw new BadRequestException(`Invalid handler format: ${handler}`);
    }

    const app = await this.registry.findOne(appId);
    if (!app) throw new NotFoundException(`App ${appId} not found`);

    // MC11 授权到期、停用排空、伴随服务降级（与 MC07 待办快捷动作共用，见 runtime/handler-invocation.ts）
    // 只读期内照常转发，invocation.license 告知应用
    const license = assertAppCallable(appId, app, {
      isDraining: id => this.activation.isDraining(id),
      isDegraded: id => this.companions.isDegraded(id),
    });
    // 白名单校验
    assertHandlerDeclared(app, handler);

    // MC19：凭据调用
    const open: OpenCredentialClaim | undefined = req?.user?.openCredential;
    if (open) {
      if (!this.openApi) throw new ForbiddenException('应用开放接口不可用');
      const quota = await this.openApi.authorizeInvoke(open, appId, app.manifest, handler);
      req.res?.setHeader?.('X-RateLimit-Limit', String(quota.limit));
      req.res?.setHeader?.('X-RateLimit-Remaining', String(quota.remaining));
    }

    const principal = this.invocationContexts.fromRequest(req, `app-controller:${appId}`);
    const isAdmin = !open && principal?.permissions.includes('sys:admin') === true;
    if (!isAdmin) {
      if (!principal) throw new ForbiddenException(`No grant for app ${appId}`);
      // handler 声明了 required permission 时按细粒度判定，否则回退 app 粒度（兼容旧 manifest）
      const requiredPermission = await this.grants.getRequiredHandlerPermission(appId, handler);
      const allowed = requiredPermission
        ? await this.grants.hasPermissionForPrincipal(appId, requiredPermission, principal)
        : await this.grants.hasAppAccessForPrincipal(appId, principal);
      if (!allowed) {
        throw new ForbiddenException(requiredPermission
          ? `Missing permission ${requiredPermission} for app ${appId}`
          : `No grant for app ${appId}`);
      }
    }

    const call = getHandlerFunction(this.loader.getModuleRef(appId), appId, handler);
    const invocation = buildInvocation(appId, app, principal, license, {
      toolBridge: () => this.moduleRef.get(ToolBridgeService, { strict: false }),
      connections: (id, p) => this.connectionBindings.createClient(id, p),
    });
    if (!open) return call(body ?? {}, invocation);
    const started = Date.now();
    try {
      const result = await call(body ?? {}, invocation);
      await this.openApi!.logInvoke(appId, open, principal?.userId, handler, 200, Date.now() - started, invocation.requestId);
      return result;
    } catch (err: any) {
      const status = typeof err?.getStatus === 'function' ? err.getStatus() : 500;
      await this.openApi!.logInvoke(appId, open, principal?.userId, handler, status, Date.now() - started, invocation.requestId);
      throw err;
    }
  }

  // ------------------------------------------------------------------
  // License（MC11：管理员导入离线许可证文本）
  // ------------------------------------------------------------------

  /**
   * POST /api/app-store/apps/:appId/license  body: { license: string }
   * 验签、绑定与有效期都通过才写入；应用处于到期状态时复查包完整性后恢复运行。无效时 400，状态不变。
   */
  @Post('apps/:appId/license')
  async importLicense(@Param('appId') appId: string, @Body() body: any, @Req() req: any) {
    this.requireAdmin(req);
    const app = await this.registry.findOne(appId);
    if (!app) throw new NotFoundException(`App ${appId} not found`);
    const blob = typeof body?.license === 'string' ? body.license.trim() : '';
    if (!blob) throw new BadRequestException('license 不能为空');
    if (!this.appLicenses) throw new NotFoundException('License service is unavailable');
    try {
      await this.appLicenses.verifyForImport(appId, blob);
    } catch (err: any) {
      throw new BadRequestException(`许可证无效：${err?.message ?? err}`);
    }
    const result = await this.appLicenses.setLicense(appId, blob);
    await this.audit.log(appId, 'license_import', req.user?.id ?? null, {
      status: result.status, restored: result.restored, expiresAt: result.expiresAt, reason: result.reason ?? null,
    });
    return { ok: true, ...result };
  }

  // ------------------------------------------------------------------
  // Audit log
  // ------------------------------------------------------------------

  @Get('apps/:appId/audit')
  async getAuditLog(
    @Param('appId') appId: string,
    @Query('limit') limit: string | undefined,
    @Req() req: any,
  ) {
    this.requireAdmin(req);
    return this.audit.getLogs(appId, limit ? parseInt(limit) : 100);
  }

  // ------------------------------------------------------------------
  // Instances
  // ------------------------------------------------------------------

  @Get('instances')
  async getInstances(@Req() req: any) {
    this.requireAdmin(req);
    return this.instances.getAll();
  }

  // ------------------------------------------------------------------
  // Config / credentials
  // ------------------------------------------------------------------

  @Post('apps/:appId/config')
  async updateConfig(@Param('appId') appId: string, @Body() body: any, @Req() req: any) {
    this.requireAdmin(req);
    const app = await this.registry.findOne(appId);
    if (!app) throw new NotFoundException(`App ${appId} not found`);
    // secret 字段密文入 credential store，registry 只保留 secret:// 引用
    const config = await this.credentials.extractAndStoreSecrets(appId, body ?? {}, app.manifest);
    await this.registry.updateConfig(appId, config);
    await this.audit.log(appId, 'config_update', req.user?.id ?? null, { keys: Object.keys(config) });
    // secret/配置更新后重载 backend，使解析后的新值生效
    if ((app.status === 'active' || licenseStateOf(app).state === 'readonly') && app.installDir) {
      // 必须等停用完成再激活：否则伴随服务与独立进程后端会与新实例并存（T-P-14 修复竞态）
      await this.activation.deactivateApp(appId);
      await this.activation.activateApp(appId, app.installDir, app.manifest);
    }
    return { ok: true };
  }

  // ------------------------------------------------------------------
  // Logs (per-app ring buffer, SSE stream)
  // ------------------------------------------------------------------

  /**
   * GET /api/app-store/apps/:appId/logs?since=<ts>
   * 应用日志流（环形缓冲回放 + 实时推送）。鉴权：sys:admin 或持该应用授权。
   * 缓冲为易失调试设施，进程重启即空；持久审计走 /audit。
   */
  @Sse('apps/:appId/logs')
  async streamLogs(
    @Param('appId') appId: string,
    @Query('since') since: string,
    @Req() req: any,
  ): Promise<Observable<MessageEvent>> {
    const app = await this.registry.findOne(appId);
    if (!app) throw new NotFoundException(`App ${appId} not found`);
    const principal = this.invocationContexts.fromRequest(req, `app-logs:${appId}`);
    const isAdmin = principal?.permissions.includes('sys:admin') === true;
    if (!isAdmin && (!principal || !(await this.grants.hasAppAccessForPrincipal(appId, principal)))) {
      throw new ForbiddenException(`No grant for app ${appId}`);
    }

    const sinceTs = since ? parseInt(since) : 0;
    const logs = this.appLogs;
    return new Observable<MessageEvent>(subscriber => {
      for (const entry of logs.read(appId, sinceTs)) {
        subscriber.next({ data: entry } as MessageEvent);
      }
      const unsubscribe = logs.subscribe(appId, (entry: AppLogEntry) => {
        subscriber.next({ data: entry } as MessageEvent);
      });
      return () => unsubscribe();
    });
  }

  // ------------------------------------------------------------------
  // Assets (serve static files from install dir)
  // ------------------------------------------------------------------  // Public：浏览器 ESM import() 无法携带 Authorization 头。
  // 与 /api/files/view 同一先例；资产是可执行代码而非用户数据，
  // 且仅当应用已安装（installDir 存在）才可读，路径经防穿越校验。
  @Public()
  @Get('apps/:appId/assets/*')
  async serveAsset(
    @Param('appId') appId: string,
    @Req() req: any,
    @Res() res: Response,
  ) {
    const app = await this.registry.findOne(appId);
    if (!app || !app.installDir) throw new NotFoundException();

    // Express 5（NestJS 11）不再通过 params['0'] 暴露未命名通配符的捕获段，
    // 改为从 URL 派生（同时兜底 params 数组，兼容旧行为）。
    const assetPath: string | undefined =
      (Array.isArray(req.params) ? req.params[0] : req.params?.[0]) ??
      (() => {
        const idx = req.path.indexOf('/assets/');
        return idx >= 0 ? req.path.slice(idx + '/assets/'.length) : undefined;
      })();
    if (!assetPath) throw new NotFoundException();

    const data = this.assets.readAsset(app.installDir, assetPath);
    if (!data) throw new NotFoundException();
    // ESM import() 对 MIME 有严格要求：必须按扩展名返回 JavaScript 类型，
    // 不能用 listAssets（仅列根目录）匹配，否则一律回落 octet-stream 导致模块加载失败。
    res.setHeader('Content-Type', this.assets.mimeOf(assetPath));
    res.send(data);
  }

  // ------------------------------------------------------------------
  // Downloads（47 T-A-19：首方包签发的一次性下载，票据即凭据）
  // ------------------------------------------------------------------

  /**
   * GET /api/app-store/apps/:appId/downloads/:token
   *
   * Public：IDE 中的 Agent 用 curl 下载（如企业套件的需求说明书技能），不带登录 Cookie 或令牌。
   * 只对首方包、且 manifest 声明了 downloads.handler（须在 handlers 白名单中）时可用；
   * 以 { input: { token } } 调用该 handler（invocation 没有主体），票据的签发、有效期与次数由应用核对，
   * 无效时应用抛出 404 一类的错误。返回 { data, contentType?, filename? }，作为附件返回、不缓存。
   * 授权到期、停用排空与降级的检查与 invoke 通道相同。
   */
  @Public()
  @Get('apps/:appId/downloads/:token')
  async downloadFile(
    @Param('appId') appId: string,
    @Param('token') token: string,
    @Res() res: Response,
  ) {
    if (!DOWNLOAD_TOKEN_FORMAT.test(token ?? '')) throw new NotFoundException();
    const app = await this.registry.findOne(appId);
    const handler = app?.manifest?.downloads?.handler;
    if (!app || !handler || !isFirstPartyAppId(app.manifest?.appId ?? appId) || !HANDLER_FORMAT.test(handler)) {
      throw new NotFoundException();
    }
    const license = assertAppCallable(appId, app, {
      isDraining: id => this.activation.isDraining(id),
      isDegraded: id => this.companions.isDegraded(id),
    });
    assertHandlerDeclared(app, handler);
    const call = getHandlerFunction(this.loader.getModuleRef(appId), appId, handler);
    const invocation = buildInvocation(appId, app, undefined, license, {
      toolBridge: () => this.moduleRef.get(ToolBridgeService, { strict: false }),
      connections: (id, p) => this.connectionBindings.createClient(id, p),
    });
    const file = parseDownloadResult(await call({ input: { token } }, invocation));
    if (!file) {
      this.logger.warn(`downloads.handler ${handler} of ${appId} returned an invalid file`);
      throw new HttpException('App returned an invalid download', HttpStatus.BAD_GATEWAY);
    }
    for (const [k, v] of Object.entries(downloadHeaders(file))) res.setHeader(k, v);
    res.status(200).end(file.data);
  }

  // ------------------------------------------------------------------
  // Helpers
  // ------------------------------------------------------------------

  private requireAdmin(req: any): void {
    if (req.user?.role?.permissions?.includes('sys:admin') !== true) {
      throw new ForbiddenException('需要管理员权限');
    }
  }

  /** 应用授权管理：sys:admin 或设置分签 cfg:appPerms（应用权限 tab 的后端守卫） */
  private requireAppPerms(req: any): void {
    const perms: string[] = req.user?.role?.permissions ?? [];
    if (!perms.includes('sys:admin') && !perms.includes('cfg:appPerms')) {
      throw new ForbiddenException('需要应用权限管理授权（cfg:appPerms）');
    }
  }

}

/** .jzapp 上传落盘存储：大包（企业套件约 90MB）不进堆内存，避免容器 OOM */
function jzappDiskStorage() {
  return diskStorage({
    destination: (_req, _file, cb) => cb(null, os.tmpdir()),
    filename: (_req, _file, cb) =>
      cb(null, `jzapp_upload_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.jzapp`),
  });
}
