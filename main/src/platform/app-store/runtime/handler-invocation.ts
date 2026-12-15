/**
 * 调用应用控制器方法的公共部分（invoke 通道与 MC07 待办快捷动作共用，两处检查与 invocation 形状一致）：
 * - assertAppCallable：授权到期且不在只读期 403 APP_LICENSE_EXPIRED、停用排空中 409、伴随服务不健康 503；
 * - assertHandlerDeclared / getHandlerFunction：manifest 白名单与模块中的方法；
 * - buildInvocation：传给方法的第二个参数（主体、授权状态、平台工具、连接客户端）。
 */
import * as crypto from 'crypto';
import { ForbiddenException, HttpException, HttpStatus, NotFoundException } from '@nestjs/common';
import type { InstalledApp } from '../services/app-registry.service';
import type { AppConnectionClient } from '../../../agent/tool-bridge/tool-provider.interface';
import type { InvocationPrincipal } from './invocation-principal';
import type { AppLicenseSnapshot } from './process/protocol';
import { licenseStateOf } from '../app-state';

/** 'ClassName.methodName'（顺带挡掉 constructor、__proto__、toString 等危险路径） */
export const HANDLER_FORMAT = /^[A-Za-z][A-Za-z0-9_]*\.[A-Za-z][A-Za-z0-9_]*$/;

export interface AppCallGates {
  isDraining(appId: string): boolean;
  isDegraded(appId: string): { degraded: boolean; reason?: string };
}

/** 返回本次调用时的授权状态（只读期内照常调用，由应用自行拒绝写入）。appId 为调用方定位应用所用的号 */
export function assertAppCallable(
  appId: string,
  app: Pick<InstalledApp, 'status' | 'licenseReadonlyUntil'>,
  gates: AppCallGates,
): AppLicenseSnapshot {
  // MC11：授权到期且不在只读期 → 403 APP_LICENSE_EXPIRED
  const license = licenseStateOf(app);
  if (license.state === 'expired') {
    throw new ForbiddenException({
      code: 'APP_LICENSE_EXPIRED',
      message: `APP_LICENSE_EXPIRED: App ${appId} license has expired`,
    });
  }
  // 停用排空中拒绝新调用
  if (gates.isDraining(appId)) {
    throw new HttpException(`App ${appId} is deactivating`, HttpStatus.CONFLICT);
  }
  // PLAT-016：伴随服务运行期不健康 → degraded，拒绝新调用（避免产生脏结果）
  const degraded = gates.isDegraded(appId);
  if (degraded.degraded) {
    throw new HttpException(`App ${appId} degraded: ${degraded.reason}`, HttpStatus.SERVICE_UNAVAILABLE);
  }
  return license;
}

export function assertHandlerDeclared(app: Pick<InstalledApp, 'manifest'>, handler: string): void {
  const declared = (app.manifest?.backend?.controllers ?? []).flatMap(c => c.handlers ?? []);
  if (!declared.includes(handler)) {
    throw new NotFoundException(`Handler ${handler} not declared in manifest`);
  }
}

export type AppHandlerFunction = (body: unknown, invocation: unknown) => Promise<unknown>;

export function getHandlerFunction(moduleRef: unknown, appId: string, handler: string): AppHandlerFunction {
  const [className, methodName] = handler.split('.');
  const instance = (moduleRef as any)?.controllers?.[className];
  if (!instance || typeof instance[methodName] !== 'function') {
    throw new NotFoundException(`Controller ${className}.${methodName} not available for app ${appId}`);
  }
  return (body, invocation) => instance[methodName](body, invocation);
}

export interface InvocationDeps {
  /** 平台工具执行（ToolBridgeService.callTool）；不可用时返回 undefined */
  toolBridge(): { callTool(name: string, params: unknown, principal?: InvocationPrincipal): Promise<unknown> } | undefined;
  /** 以调用者身份调用连接的客户端 */
  connections(appId: string, principal?: InvocationPrincipal): AppConnectionClient;
}

export function buildInvocation(
  appId: string,
  app: Pick<InstalledApp, 'manifest'>,
  principal: InvocationPrincipal | undefined,
  license: AppLicenseSnapshot,
  deps: InvocationDeps,
) {
  const allowedPlatformTools = new Set(app.manifest?.usesPlatformTools ?? []);
  const tools = Object.freeze({
    call: async (name: string, params: unknown) => {
      if (!allowedPlatformTools.has(name)) {
        throw new ForbiddenException(`Platform tool ${name} is not declared for app ${appId}`);
      }
      const toolBridge = deps.toolBridge();
      if (!toolBridge) throw new NotFoundException('Platform tool service is unavailable');
      return toolBridge.callTool(name, params, principal);
    },
  });
  return Object.freeze({
    appId,
    requestId: crypto.randomUUID(),
    principal,
    userId: principal?.userId,
    roleIds: principal?.roleIds ?? [],
    permissions: principal?.permissions ?? [],
    license: Object.freeze({ ...license }),
    tools,
    connections: deps.connections(appId, principal),
  });
}
