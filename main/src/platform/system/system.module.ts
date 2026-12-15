import { Module } from '@nestjs/common';
import { TemporalHealthController } from './temporal-health.controller';
import { TemporalHealthService } from './temporal-health.service';

/** 平台组件状态（目前只有 Temporal，MC13）。AppConfigModule 为全局模块，无需导入 */
@Module({
  controllers: [TemporalHealthController],
  providers: [TemporalHealthService],
  exports: [TemporalHealthService],
})
export class SystemModule {}
