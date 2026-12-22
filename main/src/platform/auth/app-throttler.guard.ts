import { ExecutionContext, Injectable } from '@nestjs/common';
import { ThrottlerGuard } from '@nestjs/throttler';
import { readOpenCredentialClaim } from '../../user/user.service';

/**
 * 全局限流（每个 IP 每分钟 300 次）；MC19 凭据令牌的调用不按 IP 计，由应用开放接口按凭据限流（AppOpenApiService.authorizeInvoke）。
 * 只认签名有效的凭据令牌，伪造的令牌照常按 IP 计。
 */
@Injectable()
export class AppThrottlerGuard extends ThrottlerGuard {
  protected async shouldSkip(context: ExecutionContext): Promise<boolean> {
    if (context.getType<string>() === 'http') {
      const auth = context.switchToHttp().getRequest()?.headers?.authorization;
      if (typeof auth === 'string' && auth.startsWith('Bearer ') && readOpenCredentialClaim(auth.slice(7))) return true;
    }
    return super.shouldSkip(context);
  }
}
