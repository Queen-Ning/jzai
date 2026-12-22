import { Injectable } from '@nestjs/common';
import {
  createDevMcpPrincipal,
  createOpenApiPrincipal,
  createSystemPrincipal,
  createUserPrincipal,
  InvocationPrincipal,
} from './invocation-principal';

@Injectable()
export class InvocationContextFactory {
  fromRequest(req: any, origin = 'http'): InvocationPrincipal | undefined {
    if (!req?.user?.id) return undefined;
    // MC19：凭据令牌的调用者为集成账号（delegated，带 credentialId）
    return req.user.openCredential ? createOpenApiPrincipal(req.user, origin) : createUserPrincipal(req.user, origin);
  }

  forDevMcp(actorId: string): InvocationPrincipal {
    return createDevMcpPrincipal(actorId);
  }

  forSystem(origin: string, scopes: readonly string[] = []): InvocationPrincipal {
    return createSystemPrincipal(origin, scopes);
  }
}
