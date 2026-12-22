import { Body, Controller, ForbiddenException, Get, Headers, HttpCode, Param, Post, Query, Req, Res } from '@nestjs/common';
import { Public } from '../auth/public.decorator';
import { AppOpenApiService } from './services/app-open-api.service';
import type { OpenCredentialCreateInput } from './services/app-open-api.service';

/**
 * MC19 应用开放接口：
 * - POST /api/open/token：client credentials 换取 1 小时的访问令牌（不经登录；JSON 或表单，也接受 HTTP Basic；按 IP 全局限流）；
 * - 凭据管理（系统管理员）：GET/POST /api/app-store/apps/:appId/open-credentials，POST …/:id/rotate、…/:id/revoke。
 *   首方应用也可经门面 ctx.platform.host 管理自己的凭据（企业套件「应用API」面板）。
 * 凭据令牌只能调用应用的 invoke（JwtAuthGuard 按 @OpenApiRoute 拒绝其他路由）。
 */
@Controller()
export class AppOpenApiController {
  constructor(private readonly openApi: AppOpenApiService) {}

  @Public()
  @Post('api/open/token')
  @HttpCode(200)
  async token(@Body() body: Record<string, unknown>, @Headers('authorization') authorization: string | undefined, @Res({ passthrough: true }) res: any) {
    res?.setHeader?.('Cache-Control', 'no-store');
    res?.setHeader?.('Pragma', 'no-cache');
    return this.openApi.issueToken(body, authorization);
  }

  @Get('api/app-store/apps/:appId/open-credentials')
  async list(@Param('appId') appId: string, @Query('scopeRef') scopeRef: string | undefined, @Req() req: any) {
    this.requireAdmin(req);
    return this.openApi.list(appId, scopeRef === undefined ? {} : { scopeRef });
  }

  @Post('api/app-store/apps/:appId/open-credentials')
  async create(@Param('appId') appId: string, @Body() body: OpenCredentialCreateInput, @Req() req: any) {
    this.requireAdmin(req);
    return this.openApi.create(appId, body ?? ({} as OpenCredentialCreateInput), req.user?.id ?? null);
  }

  @Post('api/app-store/apps/:appId/open-credentials/:id/rotate')
  @HttpCode(200)
  async rotate(@Param('appId') appId: string, @Param('id') id: string, @Body() body: { graceHours?: number }, @Req() req: any) {
    this.requireAdmin(req);
    return this.openApi.rotate(appId, id, req.user?.id ?? null, body?.graceHours);
  }

  @Post('api/app-store/apps/:appId/open-credentials/:id/revoke')
  @HttpCode(200)
  async revoke(@Param('appId') appId: string, @Param('id') id: string, @Req() req: any) {
    this.requireAdmin(req);
    return this.openApi.revoke(appId, id, req.user?.id ?? null);
  }

  private requireAdmin(req: any) {
    if (!req?.user?.role?.permissions?.includes('sys:admin')) throw new ForbiddenException('需要系统管理员权限');
  }
}
