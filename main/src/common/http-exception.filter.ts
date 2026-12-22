import { ExceptionFilter, Catch, ArgumentsHost, HttpException, HttpStatus, Logger } from '@nestjs/common';
import { Request, Response } from 'express';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(GlobalExceptionFilter.name);

  catch(exception: unknown, host: ArgumentsHost) {
    // Only handle HTTP contexts
    if (host.getType() !== 'http') return;

    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();

    let status: number;
    let message: string;

    let code: string | undefined;
    let details: unknown;
    let oauth: { error: string; error_description: string } | undefined;
    if (exception instanceof HttpException) {
      status = exception.getStatus();
      const resp = exception.getResponse();
      message = typeof resp === 'string' ? resp : (resp as any).message || exception.message;
      if (Array.isArray(message)) message = message.join('; ');
      // 知识库模块习惯抛 `{ detail: '...' }`（Nest 默认会把它当响应体透给前端），
      // 但本过滤器只认 message/details，结果所有 4xx 都变成一句 "Bad Request Exception"，
      // 前端拿不到「不支持的文件类型」「上传路径必须位于 /raw/ 下」这类可操作信息。
      // 这里把 detail 一并接受：有 message 就用 message，否则用 detail 兜底。
      if (resp && typeof resp === 'object' && (resp as any).detail !== undefined) {
        if (!(resp as any).message && message === exception.message) message = String((resp as any).detail);
        if ((resp as any).details === undefined) details = (resp as any).detail;
      }
      // 机器可读的错误码（如 APP_LICENSE_EXPIRED）：异常响应对象带字符串 code 时原样透出
      if (resp && typeof resp === 'object' && typeof (resp as any).code === 'string') code = (resp as any).code;
      // 结构化的错误明细（如应用 invoke 返回的逐项校验问题、冲突的原因）：异常响应对象带 details 时原样透出（企业套件 55 可视编辑）
      if (resp && typeof resp === 'object' && (resp as any).details !== undefined) details = (resp as any).details;
      // MC19 换取令牌（POST /api/open/token）：OAuth 2.0 的错误体（RFC 6749 §5.2）带 error 与 error_description，原样透出
      if (resp && typeof resp === 'object' && typeof (resp as any).error === 'string' && typeof (resp as any).error_description === 'string') {
        oauth = { error: (resp as any).error, error_description: (resp as any).error_description };
      }
    } else {
      status = HttpStatus.INTERNAL_SERVER_ERROR;
      message = '服务器内部错误';
      this.logger.error(`Unhandled exception on ${request.method} ${request.url}`, (exception as any)?.stack);
    }

    response.status(status).json({
      statusCode: status,
      ...(code ? { code } : {}),
      message,
      ...(details !== undefined ? { details } : {}),
      ...(oauth ?? {}),
      timestamp: new Date().toISOString(),
      path: request.url,
    });
  }
}
