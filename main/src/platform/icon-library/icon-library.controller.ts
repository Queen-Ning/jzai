import {
  Body, Controller, Delete, ForbiddenException, Get, Headers, Param, Post, UnauthorizedException,
} from '@nestjs/common';
import { IconLibraryService } from './icon-library.service';
import { UserService } from '../../user/user.service';

@Controller('api/icon-library')
export class IconLibraryController {
  constructor(
    private readonly service: IconLibraryService,
    private readonly userService: UserService,
  ) {}

  private extractUser(auth: string) {
    if (!auth?.startsWith('Bearer ')) return null;
    return this.userService.verifyToken(auth.slice(7));
  }

  /** 系统外观管理权限：管理员或 cfg:appearance 分签授权 */
  private requireAppearance(auth: string) {
    const token = auth?.startsWith('Bearer ') ? auth.slice(7) : null;
    if (!token) throw new UnauthorizedException();
    if (
      !this.userService.hasPermission(token, 'sys:admin') &&
      !this.userService.hasPermission(token, 'cfg:appearance')
    ) {
      throw new ForbiddenException('需要系统外观管理权限（系统管理员或系统外观授权）');
    }
  }

  /** 当前用户可见的平台图标库（全局共享 + 预留的用户私有） */
  @Get()
  async list(@Headers('authorization') auth: string) {
    const user = this.extractUser(auth);
    if (!user) throw new UnauthorizedException();
    return this.service.list(user.id);
  }

  /** 已安装且声明了 iconPack 的应用 */
  @Get('packs')
  async packs(@Headers('authorization') auth: string) {
    const user = this.extractUser(auth);
    if (!user) throw new UnauthorizedException();
    return this.service.listPacks();
  }

  /** 从应用图标包载入一批图标到平台图标库（任何登录用户可载入） */
  @Post('import')
  async import(
    @Headers('authorization') auth: string,
    @Body() body: { appId: string; style: string; names: string[] },
  ) {
    const user = this.extractUser(auth);
    if (!user) throw new UnauthorizedException();
    return this.service.importFromApp(body?.appId, body?.style, body?.names || [], user.id);
  }

  /** 批量卸载应用来源图标（管理员或 cfg:appearance）；系统默认内置图标不可卸载 */
  @Post('batch-remove')
  async batchRemove(@Headers('authorization') auth: string, @Body() body: { ids: string[] }) {
    this.requireAppearance(auth);
    return this.service.batchRemove(body?.ids || []);
  }

  /** 手动移除单个应用来源图标（管理员或 cfg:appearance）；移除后引用处自动回落系统默认图标 */
  @Delete(':id')
  async remove(@Headers('authorization') auth: string, @Param('id') id: string) {
    this.requireAppearance(auth);
    return this.service.remove(id);
  }
}
