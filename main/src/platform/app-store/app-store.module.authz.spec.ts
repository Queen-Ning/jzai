/**
 * T-P-01-C10（MC01）：以真实 AppStoreModule 编译测试模块，DevMcpService 的 ResourceAccessService 已注入。
 * 只 compile（实例化依赖图），不 init，不触发启动钩子与数据库连接。
 */
import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { AppConfigModule } from '../../config/app-config.module';
import { CacheModule } from '../../cache/cache.module';
import { ResourceAccessService } from '../authz/resource-access.service';
import { AppStoreModule } from './app-store.module';
import { DevMcpService } from './services/dev-mcp.service';

describe('AppStoreModule 接线 AuthzModule', () => {
  it('C10：DevMcpService.access 为 ResourceAccessService 实例', async () => {
    const moduleRef = await Test.createTestingModule({
      // 与 AppModule 相同的全局模块（ConfigModule、AppConfigModule、CacheModule）
      imports: [ConfigModule.forRoot({ isGlobal: true }), AppConfigModule, CacheModule, AppStoreModule],
    }).compile();
    try {
      const svc = moduleRef.get(DevMcpService);
      expect((svc as any).access).toBeInstanceOf(ResourceAccessService);
      expect((svc as any).access).toBe(moduleRef.get(ResourceAccessService));
    } finally {
      await moduleRef.close();
    }
  }, 60000);
});
