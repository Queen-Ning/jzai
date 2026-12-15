import { Module } from '@nestjs/common';
import { AppStoreModule } from '../app-store/app-store.module';
import { InboxController } from './inbox.controller';
import { InboxEventsService } from './inbox-events.service';
import { InboxService } from './inbox.service';

/**
 * 消息与待办中心（MC07）。依赖 AppStoreModule（注册表、加载器、激活与降级状态、连接、审计）；
 * 反方向（激活时注入 ctx.inbox、卸载时清理）经全局容器惰性取得 InboxService，不形成模块环。
 */
@Module({
  imports: [AppStoreModule],
  controllers: [InboxController],
  providers: [InboxService, InboxEventsService],
  exports: [InboxService],
})
export class InboxModule {}
