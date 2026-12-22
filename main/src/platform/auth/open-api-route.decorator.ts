import { SetMetadata } from '@nestjs/common';

/**
 * MC19 应用开放接口：凭据令牌（集成账号的身份）只能调用标注了 @OpenApiRoute() 的路由（应用的 invoke），
 * 其他路由由 JwtAuthGuard 拒绝（403）。
 */
export const OPEN_API_ROUTE_KEY = 'openApiRoute';
export const OpenApiRoute = () => SetMetadata(OPEN_API_ROUTE_KEY, true);
