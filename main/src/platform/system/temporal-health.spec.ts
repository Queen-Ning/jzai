/**
 * T-P-17（MC13）：GET /api/system/temporal/health —— 管理员接口，TCP 探测配置的地址。
 */
import * as net from 'net';
import { PERMISSIONS_KEY } from '../authz/require-permission.decorator';
import { TemporalHealthController } from './temporal-health.controller';
import { TemporalHealthService, probeTcp } from './temporal-health.service';

function serviceWith(systemConfig: Record<string, unknown>) {
  const config = { getSystemConfig: () => systemConfig } as any;
  return new TemporalHealthService(config);
}

/** 起一个本地 TCP 服务，返回端口；关闭后该端口通常不再监听 */
async function listen(): Promise<{ port: number; close: () => Promise<void> }> {
  const server = net.createServer(socket => socket.end());
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return { port, close: () => new Promise<void>(resolve => server.close(() => resolve())) };
}

describe('Temporal 健康检查（MC13 / T-P-17）', () => {
  const saved = { enabled: process.env.TEMPORAL_ENABLED, address: process.env.TEMPORAL_ADDRESS };
  beforeEach(() => {
    delete process.env.TEMPORAL_ENABLED;
    delete process.env.TEMPORAL_ADDRESS;
  });
  afterAll(() => {
    if (saved.enabled === undefined) delete process.env.TEMPORAL_ENABLED; else process.env.TEMPORAL_ENABLED = saved.enabled;
    if (saved.address === undefined) delete process.env.TEMPORAL_ADDRESS; else process.env.TEMPORAL_ADDRESS = saved.address;
  });

  it('the endpoint is admin-only (@RequireAdmin on the controller)', () => {
    expect(Reflect.getMetadata(PERMISSIONS_KEY, TemporalHealthController)).toEqual(['sys:admin']);
    expect(Reflect.getMetadata('path', TemporalHealthController)).toBe('api/system/temporal');
    expect(Reflect.getMetadata('path', TemporalHealthController.prototype.check)).toBe('health');
  });

  // T-P-17-C07（单元部分）：未启用时不探测，reachable 为 null，设置页显示「未启用」
  it('reports disabled without probing', async () => {
    const health = await serviceWith({ temporal: { enabled: false, address: 'temporal:7233' } }).check();
    expect(health).toMatchObject({ enabled: false, address: 'temporal:7233', reachable: null });
    expect(health.latencyMs).toBeUndefined();
  });

  it('reports reachable with latency when the address accepts TCP connections', async () => {
    const srv = await listen();
    try {
      const health = await serviceWith({ temporal: { enabled: true, address: `127.0.0.1:${srv.port}` } }).check();
      expect(health).toMatchObject({ enabled: true, reachable: true });
      expect(typeof health.latencyMs).toBe('number');
      expect(new Date(health.checkedAt).toString()).not.toBe('Invalid Date');
    } finally {
      await srv.close();
    }
  });

  it('reports unreachable with the socket error when nothing listens', async () => {
    const srv = await listen();
    await srv.close();
    const health = await serviceWith({ temporal: { enabled: true, address: `127.0.0.1:${srv.port}` } }).check();
    expect(health).toMatchObject({ enabled: true, reachable: false, error: 'ECONNREFUSED' });
  });

  it('reports a malformed address without probing', async () => {
    const health = await serviceWith({ temporal: { enabled: true, address: 'http://temporal:7233' } }).check();
    expect(health).toMatchObject({ enabled: true, reachable: false, error: '地址格式应为 host:port' });
  });

  it('environment variables override system.json (TEMPORAL_ENABLED / TEMPORAL_ADDRESS)', async () => {
    const srv = await listen();
    try {
      process.env.TEMPORAL_ENABLED = 'true';
      process.env.TEMPORAL_ADDRESS = `127.0.0.1:${srv.port}`;
      const health = await serviceWith({ temporal: { enabled: false, address: 'temporal:7233' } }).check();
      expect(health).toMatchObject({ enabled: true, address: `127.0.0.1:${srv.port}`, reachable: true });
    } finally {
      await srv.close();
    }
  });

  it('probeTcp reports success and failure directly', async () => {
    const srv = await listen();
    try {
      await expect(probeTcp('127.0.0.1', srv.port, 1000)).resolves.toMatchObject({ ok: true });
    } finally {
      await srv.close();
    }
    await expect(probeTcp('127.0.0.1', srv.port, 1000)).resolves.toEqual({ ok: false, error: 'ECONNREFUSED' });
  });

  it('the controller returns the service result', async () => {
    const service = serviceWith({});
    const controller = new TemporalHealthController(service);
    await expect(controller.check()).resolves.toMatchObject({ enabled: false, reachable: null });
  });
});
