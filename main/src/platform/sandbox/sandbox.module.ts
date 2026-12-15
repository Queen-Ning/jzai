import { Module } from '@nestjs/common';
import { DbModule } from '../../db/db.module';
import { McpRegistryModule } from '../../capability/mcp/mcp-registry.module';
import { SkillModule } from '../../capability/skill/skill.module';
import { SandboxService } from './sandbox.service';

/**
 * 隔离插件运行平台（MC16）。注册表、审计、应用日志经全局容器惰性取得（AppStoreModule 的门面反过来
 * 经同样方式取得 SandboxService），两边不互相导入模块。
 */
@Module({
  imports: [DbModule, McpRegistryModule, SkillModule],
  providers: [SandboxService],
  exports: [SandboxService],
})
export class SandboxModule {}
