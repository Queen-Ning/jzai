import { Body, Controller, Get, Param, Post, Query, Req, UnauthorizedException } from '@nestjs/common';
import { InboxService } from './inbox.service';

/**
 * 当前用户的消息与待办（MC07）。鉴权由全局 JwtAuthGuard 完成；每个接口只作用于 req.user 本人的数据。
 *   GET  /api/inbox/summary                      计数（待办、紧急待办、未读消息）
 *   GET  /api/inbox/tasks?state=open|done&limit= 待办或已办
 *   GET  /api/inbox/messages?unread=1&limit=     消息
 *   POST /api/inbox/messages/read                { ids?: string[], all?: boolean }
 *   POST /api/inbox/tasks/:id/actions/:actionId  { input?: string } 执行快捷动作
 */
@Controller('api/inbox')
export class InboxController {
  constructor(private readonly inbox: InboxService) {}

  private userId(req: any): string {
    const id = req?.user?.id;
    if (!id) throw new UnauthorizedException();
    return id;
  }

  @Get('summary')
  summary(@Req() req: any) {
    return this.inbox.counts(this.userId(req));
  }

  @Get('tasks')
  tasks(@Req() req: any, @Query('state') state?: string, @Query('limit') limit?: string) {
    return this.inbox.listTasks(this.userId(req), state === 'done' ? 'done' : 'open', Number(limit) || 50);
  }

  @Get('messages')
  messages(@Req() req: any, @Query('unread') unread?: string, @Query('limit') limit?: string) {
    return this.inbox.listMessages(this.userId(req), unread === '1' || unread === 'true', Number(limit) || 50);
  }

  @Post('messages/read')
  markRead(@Req() req: any, @Body() body: { ids?: unknown; all?: unknown }) {
    return this.inbox.markRead(this.userId(req), body?.ids, body?.all === true);
  }

  @Post('tasks/:id/actions/:actionId')
  runAction(@Param('id') id: string, @Param('actionId') actionId: string, @Body() body: unknown, @Req() req: any) {
    this.userId(req);
    return this.inbox.runAction(id, actionId, body, req.user);
  }
}
