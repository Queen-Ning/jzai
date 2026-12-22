import { Module } from '@nestjs/common';
import { DbModule } from '../../db/db.module';
import { WorkspaceModule } from '../../workspace/workspace.module';
import { SkillModule } from '../../capability/skill/skill.module';
import { McpRegistryModule } from '../../capability/mcp/mcp-registry.module';
import { KnowledgeModule } from '../../knowledge/knowledge.module';
import { AuthzModule } from '../authz/authz.module';
import { AppCapabilityModule } from './app-capability.module';
import { AppRegistryService } from './services/app-registry.service';
import { AppSchemaService } from './services/app-schema.service';
import { AppPoolService } from './services/app-pool.service';
import { AppMigrationService } from './services/app-migration.service';
import { AppInstallService } from './services/app-install.service';
import { AppUninstallService } from './services/app-uninstall.service';
import { AppUpgradeService } from './services/app-upgrade.service';
import { AppGrantService } from './services/app-grant.service';
import { AppMcpExposeService } from './services/app-mcp-expose.service';
import { AppAssetService } from './services/app-asset.service';
import { AppAuditService } from './services/app-audit.service';
import { AppCredentialService } from './services/app-credential.service';
import { AppStagingService } from './services/app-staging.service';
import { AppLicenseService } from './services/app-license.service';
import { AppLicenseRuntimeService } from './services/app-license-runtime.service';
import { PackageSignatureService } from './services/package-signature.service';
import { BuiltinAppSeedService } from './services/builtin-app-seed.service';
import { SafeArchiveService } from './services/safe-archive.service';
import { AppInstallOperationService } from './services/app-install-operation.service';
import { AppLogService } from './services/app-log.service';
import { AppPlatformService } from './services/app-platform.service';
import { AppConnectionBindingService } from './services/app-connection-binding.service';
import { AppServicePrincipalService } from './services/app-service-principal.service';
import { DevMcpService } from './services/dev-mcp.service';
import { DevUploadService } from './services/dev-upload.service';
import { DevMcpController } from './dev-mcp.controller';
import { AppInstanceService } from './services/app-instance.service';
import { AppValidatorService } from './validators/app-validator.service';
import { AppActivationService } from './services/app-activation.service';
import { IsolationService } from './runtime/isolation.service';
import { DynamicModuleLoader } from './runtime/dynamic-module.loader';
import { BACKEND_PROCESS_STATUS, CompanionServiceManager } from './runtime/companion-service.manager';
import { ProcessRuntimeService } from './runtime/process/process-runtime.service';
import { InvocationContextFactory } from './runtime/invocation-context.factory';
import { AppStoreController } from './app-store.controller';
import { AppKbProxyController } from './app-kb-proxy.controller';
import { AppConnectionBindingController } from './app-connection-binding.controller';
import { AppServicePrincipalController } from './app-service-principal.controller';
import { AppOpenApiService } from './services/app-open-api.service';
import { AppOpenApiController } from './app-open-api.controller';

@Module({
  // AuthzModule：DevMcpService 的 ResourceAccessService 是 @Optional 注入，不导入则为 undefined、工具授权检查不执行（MC01）
  imports: [DbModule, WorkspaceModule, SkillModule, McpRegistryModule, AppCapabilityModule, KnowledgeModule, AuthzModule],
  controllers: [
    AppStoreController,
    AppKbProxyController,
    AppConnectionBindingController,
    AppServicePrincipalController,
    DevMcpController,
    // MC19：应用开放接口（换取令牌与凭据管理）
    AppOpenApiController,
  ],
  providers: [
    AppRegistryService,
    AppSchemaService,
    AppPoolService,
    AppMigrationService,
    AppValidatorService,
    AppInstallService,
    AppUninstallService,
    AppUpgradeService,
    AppGrantService,
    AppMcpExposeService,
    AppAssetService,
    AppAuditService,
    AppCredentialService,
    AppInstallOperationService,
    SafeArchiveService,
    AppStagingService,
    AppLicenseService,
    // MC11：订阅授权与运行联动（到期停用、只读期、续订恢复）
    AppLicenseRuntimeService,
    PackageSignatureService,
    BuiltinAppSeedService,
    AppInstanceService,
    AppActivationService,
    IsolationService,
    ProcessRuntimeService,
    { provide: BACKEND_PROCESS_STATUS, useExisting: ProcessRuntimeService },
    DynamicModuleLoader,
    CompanionServiceManager,
    InvocationContextFactory,
    AppLogService,
    AppPlatformService,
    AppServicePrincipalService,
    AppConnectionBindingService,
    DevMcpService,
    DevUploadService,
    AppOpenApiService,
  ],
  exports: [
    AppCapabilityModule,
    AppRegistryService,
    AppPoolService,
    AppInstanceService,
    AppGrantService,
    AppMcpExposeService,
    AppCredentialService,
    IsolationService,
    DynamicModuleLoader,
    CompanionServiceManager,
    AppActivationService,
    AppLogService,
    AppPlatformService,
    AppConnectionBindingService,
    AppLicenseService,
    AppLicenseRuntimeService,
    PackageSignatureService,
    // MC07：InboxModule 写快捷动作审计
    AppAuditService,
    AppOpenApiService,
  ],
})
export class AppStoreModule {}
