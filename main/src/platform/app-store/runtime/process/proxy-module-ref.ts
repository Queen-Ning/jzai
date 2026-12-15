/**
 * ProxyModuleRef —— 父进程中代表子进程里的应用模块（MC09），形态与同进程 forApp(ctx) 的返回值相同：
 * { toolProviders, controllers, onActivate, onDeactivate, onLicenseChange }，
 * 因此 AppActivationService、DynamicToolProviderRegistry 与 invoke 通道不需要区分运行方式。
 *
 * 控制器方法：invocation 中可序列化的部分（appId、requestId、principal、userId、roleIds、permissions）
 * 发给子进程；invocation.tools 与 invocation.connections 留在父进程，以 requestId 为句柄供子进程回调，
 * 调用结束即释放。
 */
import * as crypto from 'crypto';
import { HttpException, HttpStatus } from '@nestjs/common';
import { APP_PROCESS_EXITED } from './rpc-channel';
import { HostCallbackRegistry } from './host-services';
import { ProxyToolProvider, ProxyToolProviderOptions } from './proxy-tool-provider';
import { CHILD_METHODS, InvocationSnapshot, ReadyResult, RpcLike, decodeRemoteError } from './protocol';

/** 子进程正在重启（降级）时，代理请求立即以此错误失败 */
export const APP_SERVICE_UNHEALTHY = 'APP_SERVICE_UNHEALTHY';

/**
 * 控制器错误还原：HttpException 一类（名称以 Exception 结尾、带 4xx/5xx 状态与 getResponse）
 * 还原为主台的 HttpException，使 Nest 返回与同进程相同的状态码与响应体；其余为普通 Error（500）。
 */
export function decodeControllerError(err: unknown): unknown {
  const decoded = decodeRemoteError(err);
  if (!(decoded instanceof Error)) return decoded;
  const e = decoded as Error & Record<string, any>;
  if (
    typeof e.name === 'string' && e.name.endsWith('Exception')
    && typeof e.getResponse === 'function'
    && Number.isInteger(e.status) && e.status >= 400 && e.status <= 599
  ) {
    const http = new HttpException(e.getResponse(), e.status);
    http.name = e.name;
    return http;
  }
  return e;
}

export interface ProxyModuleRefOptions extends ProxyToolProviderOptions {
  appId: string;
  /** 单次 invoke 的超时，默认 10 分钟 */
  invokeTimeoutMs?: number;
  /** onActivate 的超时，默认 5 分钟 */
  activateTimeoutMs?: number;
  /** onDeactivate 的超时，默认 30 秒（与 shutdownGraceSec 默认值一致） */
  deactivateTimeoutMs?: number;
}

export interface ProxyModuleRef {
  toolProviders: ProxyToolProvider[];
  controllers: Record<string, Record<string, (body: unknown, invocation?: any) => Promise<unknown>>>;
  onActivate?: () => Promise<void>;
  onDeactivate: (reason: string) => Promise<void>;
  onLicenseChange: (state: unknown) => void;
}

export function createProxyModuleRef(
  rpc: RpcLike,
  ready: ReadyResult,
  registry: HostCallbackRegistry,
  options: ProxyModuleRefOptions,
): ProxyModuleRef {
  const invokeTimeoutMs = options.invokeTimeoutMs ?? 10 * 60_000;

  const controllers: ProxyModuleRef['controllers'] = {};
  for (const [className, methods] of Object.entries(ready.controllers ?? {})) {
    const proxy: Record<string, (body: unknown, invocation?: any) => Promise<unknown>> = {};
    for (const method of methods) {
      proxy[method] = async (body: unknown, invocation?: any) => {
        const requestId: string = typeof invocation?.requestId === 'string' ? invocation.requestId : crypto.randomUUID();
        const snapshot: InvocationSnapshot = {
          appId: invocation?.appId ?? options.appId,
          requestId,
          principal: invocation?.principal,
          userId: invocation?.userId,
          roleIds: invocation?.roleIds ?? [],
          permissions: invocation?.permissions ?? [],
          ...(invocation?.license ? { license: { ...invocation.license } } : {}),
        };
        registry.registerInvocation(requestId, { tools: invocation?.tools, connections: invocation?.connections });
        try {
          return await rpc.request(
            CHILD_METHODS.controllerInvoke,
            { className, method, body: body ?? {}, invocation: snapshot },
            { timeoutMs: invokeTimeoutMs },
          );
        } catch (err: any) {
          if (err?.code === APP_PROCESS_EXITED || err?.code === APP_SERVICE_UNHEALTHY) {
            throw new HttpException(`App ${options.appId} process unavailable: ${err.message}`, HttpStatus.SERVICE_UNAVAILABLE);
          }
          throw decodeControllerError(err);
        } finally {
          registry.releaseInvocation(requestId);
        }
      };
    }
    controllers[className] = proxy;
  }

  const ref: ProxyModuleRef = {
    toolProviders: (ready.toolProviders ?? []).map(d => new ProxyToolProvider(rpc, d, registry, options)),
    controllers,
    onDeactivate: async (reason: string) => {
      if (rpc.closed) return;
      try {
        await rpc.request(CHILD_METHODS.deactivate, { reason }, { timeoutMs: options.deactivateTimeoutMs ?? 30_000 });
      } catch (err: any) {
        // 子进程在回复前退出也算停用完成
        if (err?.code !== APP_PROCESS_EXITED) throw decodeRemoteError(err);
      }
    },
    onLicenseChange: (state: unknown) => rpc.notify(CHILD_METHODS.licenseChange, state),
  };
  if (ready.hooks?.onActivate) {
    ref.onActivate = async () => {
      try {
        await rpc.request(CHILD_METHODS.activate, {}, { timeoutMs: options.activateTimeoutMs ?? 5 * 60_000 });
      } catch (err) {
        throw decodeRemoteError(err);
      }
    };
  }
  return ref;
}
