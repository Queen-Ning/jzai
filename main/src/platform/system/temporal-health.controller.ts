import { Controller, Get } from '@nestjs/common';
import { RequireAdmin } from '../authz/require-permission.decorator';
import { TemporalHealthService } from './temporal-health.service';

/**
 * Temporal 平台组件健康检查（MC13）：管理员在设置页查看是否启用、地址与 TCP 可达性。
 */
@Controller('api/system/temporal')
@RequireAdmin()
export class TemporalHealthController {
  constructor(private readonly health: TemporalHealthService) {}

  @Get('health')
  check() {
    return this.health.check();
  }
}
