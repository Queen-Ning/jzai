import { BadRequestException, HttpException, HttpStatus } from '@nestjs/common';
import { GlobalExceptionFilter } from './http-exception.filter';

/** 全局异常过滤器：错误体的 code 与 details 原样透出（企业套件 55 可视编辑需要逐项问题与冲突明细） */
describe('GlobalExceptionFilter', () => {
  const run = (exception: unknown) => {
    const json = jest.fn();
    const status = jest.fn(() => ({ json }));
    const host = {
      getType: () => 'http',
      switchToHttp: () => ({ getResponse: () => ({ status }), getRequest: () => ({ method: 'POST', url: '/api/x' }) }),
    };
    new GlobalExceptionFilter().catch(exception, host as never);
    return { status: (status.mock.calls[0] as unknown[])[0], body: json.mock.calls[0][0] };
  };

  it('应用错误体带 code 与 details 时透出', () => {
    const details = [{ path: 'elements[0].type', message: '无效的取值' }];
    const r = run(new HttpException({ code: 'VALIDATION_FAILED', message: '变更项不合规则', details, requestId: 'r1' }, HttpStatus.BAD_REQUEST));
    expect(r.status).toBe(400);
    expect(r.body).toMatchObject({ statusCode: 400, code: 'VALIDATION_FAILED', message: '变更项不合规则', details, path: '/api/x' });
  });

  it('没有 details 时不加这个字段；字符串响应照旧', () => {
    expect(run(new HttpException({ code: 'NOT_FOUND', message: '没有' }, HttpStatus.NOT_FOUND)).body).not.toHaveProperty('details');
    expect(run(new BadRequestException('格式不对')).body).toMatchObject({ statusCode: 400, message: '格式不对' });
    expect(run(new BadRequestException('格式不对')).body).not.toHaveProperty('details');
  });

  it('MC19：OAuth 2.0 的错误体透出 error 与 error_description；没有时不加', () => {
    const r = run(new HttpException({ error: 'invalid_client', error_description: '凭据无效' }, HttpStatus.UNAUTHORIZED));
    expect(r.status).toBe(401);
    expect(r.body).toMatchObject({ statusCode: 401, error: 'invalid_client', error_description: '凭据无效' });
    expect(run(new BadRequestException('格式不对')).body).not.toHaveProperty('error_description');
  });
  it('非 HttpException 为 500，不透出内部信息', () => {
    const r = run(Object.assign(new Error('boom'), { details: 'secret' }));
    expect(r.status).toBe(500);
    expect(r.body).not.toHaveProperty('details');
  });
});
