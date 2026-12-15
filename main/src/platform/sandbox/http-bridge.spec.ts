import { HttpBridge, HttpConnectionInfo, TransportRequest, TransportResponse, expandIPv6, isBlockedAddress, redactSecrets } from './http-bridge';
import { BridgeArtifactInfo } from './capability-bridge';
import { SandboxError } from './sandbox.types';

const ARTIFACT: BridgeArtifactInfo = {
  handle: 'h', hostAppId: 'io.jzai.host', appId: 'com.acme.orders', version: '1.0.0', artifactId: 'ship',
  digest: `sha256:${'a'.repeat(64)}`, mode: 'bridged', capabilities: [], http: [{ connectionId: 'carrier', operationId: 'ship' }],
};
const API_KEY = 'sk-test-carrier-0123456789abcdef';

function connection(ops: unknown[]): HttpConnectionInfo {
  return { name: 'carrier', enabled: true, authSystem: 'carrier', authScope: 'global', httpOperations: ops };
}

const SHIP = { id: 'ship', method: 'POST', origin: 'https://carrier.test', path: '/v1/ship', auth: { header: 'Authorization', value: 'Bearer {api_key}' } };

function setup(opts: {
  ops?: unknown[];
  resolve?: Record<string, string[]>;
  responses?: Array<Partial<TransportResponse>>;
  canUse?: boolean;
} = {}) {
  const sent: TransportRequest[] = [];
  const audits: Array<Record<string, unknown>> = [];
  const responses = [...(opts.responses ?? [{ status: 200, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"tracking":"T1"}') }])];
  const bridge = new HttpBridge({
    connection: name => (name === 'carrier' ? connection(opts.ops ?? [SHIP]) : undefined),
    canUse: async () => opts.canUse ?? true,
    credentials: () => ({ api_key: API_KEY }),
    audit: (_host, detail) => { audits.push(detail); },
    lookup: async host => (opts.resolve?.[host] ?? ['93.184.216.34']).map(address => ({ address, family: address.includes(':') ? 6 : 4 })),
    transport: async req => {
      sent.push(req);
      const r = responses.shift() ?? { status: 200 };
      return { status: r.status ?? 200, headers: r.headers ?? {}, body: r.body ?? Buffer.alloc(0), truncated: r.truncated ?? false };
    },
  });
  const fetch = (request: unknown, over: Partial<{ connectionId: string; operationId: string; userId: string }> = {}) => bridge.fetch({
    artifact: ARTIFACT, userId: 'u1', connectionId: 'carrier', operationId: 'ship', request, deadline: Date.now() + 5000, ...over,
  });
  return { bridge, fetch, sent, audits };
}

async function codeOf(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'OK';
  } catch (err) {
    return err instanceof SandboxError ? err.code : `UNEXPECTED ${String(err)}`;
  }
}

describe('isBlockedAddress（MC16 / T-P-23）', () => {
  it.each([
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0',
    '224.0.0.1', '255.255.255.255', '192.0.2.1', '::1', '::', 'fe80::1', 'fd00::1', 'ff02::1', '::ffff:127.0.0.1',
    '::ffff:10.0.0.1', '64:ff9b::a00:1', '2001:db8::1', 'not-an-ip',
  ])('blocks %s', ip => expect(isBlockedAddress(ip)).toBe(true));

  // 198.18.0.0/15 不拦截：代理的 fake-ip 模式把外部域名解析到这一段
  it.each(['93.184.216.34', '8.8.8.8', '172.32.0.1', '198.18.4.206', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('allows %s', ip => {
    expect(isBlockedAddress(ip)).toBe(false);
  });

  it('expands IPv6 text', () => {
    expect(expandIPv6('::ffff:1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x0102, 0x0304]);
    expect(expandIPv6('2001:db8::1')).toEqual([0x2001, 0xdb8, 0, 0, 0, 0, 0, 1]);
    expect(expandIPv6('1:2:3')).toBeNull();
  });
});

describe('HttpBridge（MC16 / T-P-23）', () => {
  // T-P-23-C10
  it('C10: calls the allowed operation with the injected key; the key never reaches the plugin or the audit', async () => {
    const t = setup({ responses: [{ status: 201, headers: { 'content-type': 'application/json', 'x-echo': API_KEY }, body: Buffer.from(`{"ok":true,"echo":"${API_KEY}"}`) }] });
    const result = await t.fetch({ body: { orderId: 'SO-1' } });
    expect(t.sent).toHaveLength(1);
    expect(t.sent[0].url.toString()).toBe('https://carrier.test/v1/ship');
    expect(t.sent[0].method).toBe('POST');
    expect(t.sent[0].headers.authorization).toBe(`Bearer ${API_KEY}`);
    expect(t.sent[0].address).toBe('93.184.216.34');
    expect(result.status).toBe(201);
    expect(result.body).toBe('{"ok":true,"echo":"[REDACTED]"}');
    expect(Object.keys(result.headers)).toEqual(['content-type']);
    expect(JSON.stringify(result)).not.toContain(API_KEY);
    expect(JSON.stringify(t.audits)).not.toContain(API_KEY);
    expect(t.audits).toEqual([expect.objectContaining({ connection: 'carrier', operation: 'ship', outcome: 'success', status: 201, method: 'POST' })]);
  });

  // T-P-23-C09
  it('C09: other origins, plain HTTP, other paths and private redirects are all refused without an outbound request where possible', async () => {
    // 插件不能给出 URL：带 url 字段的请求不合规
    const t1 = setup();
    expect(await codeOf(t1.fetch({ url: 'https://evil.test/x' }))).toBe('PLUGIN_HTTP_REQUEST_INVALID');
    // 未登记的操作（其他路径）
    expect(await codeOf(t1.fetch({}, { operationId: 'other' }))).toBe('PLUGIN_HTTP_OPERATION_UNKNOWN');
    // 未登记的连接（其他 origin）
    expect(await codeOf(t1.fetch({}, { connectionId: 'evil' }))).toBe('PLUGIN_HTTP_OPERATION_UNKNOWN');
    expect(t1.sent).toHaveLength(0);

    // 操作登记为 http：拒绝
    const t2 = setup({ ops: [{ ...SHIP, origin: 'http://carrier.test' }] });
    expect(await codeOf(t2.fetch({}))).toBe('PLUGIN_HTTP_DESTINATION_BLOCKED');
    expect(t2.sent).toHaveLength(0);

    // 路径参数不能带斜杠或 ..
    const t3 = setup({ ops: [{ ...SHIP, path: '/v1/ship/{id}' }] });
    expect(await codeOf(t3.fetch({ pathParams: { id: '../admin' } }))).toBe('PLUGIN_HTTP_REQUEST_INVALID');
    expect(await codeOf(t3.fetch({ pathParams: { id: 'a/b' } }))).toBe('PLUGIN_HTTP_REQUEST_INVALID');
    expect(t3.sent).toHaveLength(0);

    // 重定向到其他 origin、其他路径与私网
    const t4 = setup({ responses: [{ status: 302, headers: { location: 'https://evil.test/v1/ship' } }] });
    expect(await codeOf(t4.fetch({}))).toBe('PLUGIN_HTTP_DESTINATION_BLOCKED');
    const t5 = setup({ responses: [{ status: 307, headers: { location: '/v1/admin' } }] });
    expect(await codeOf(t5.fetch({}))).toBe('PLUGIN_HTTP_DESTINATION_BLOCKED');
    const t6 = setup({ responses: [{ status: 302, headers: { location: 'http://carrier.test/v1/ship' } }] });
    expect(await codeOf(t6.fetch({}))).toBe('PLUGIN_HTTP_DESTINATION_BLOCKED');
    for (const t of [t4, t5, t6]) expect(t.sent).toHaveLength(1);

    // 目标主机解析到私网（含 DNS 重绑定：任一地址为内部地址即拒绝），不发出请求
    const t7 = setup({ resolve: { 'carrier.test': ['93.184.216.34', '10.0.0.5'] } });
    expect(await codeOf(t7.fetch({}))).toBe('PLUGIN_HTTP_DESTINATION_BLOCKED');
    expect(t7.sent).toHaveLength(0);
    const t8 = setup({ ops: [{ ...SHIP, origin: 'https://127.0.0.1:7233' }] });
    expect(await codeOf(t8.fetch({}))).toBe('PLUGIN_HTTP_DESTINATION_BLOCKED');
    const t9 = setup({ ops: [{ ...SHIP, origin: 'https://temporal:7233' }], resolve: { temporal: ['172.18.0.4'] } });
    expect(await codeOf(t9.fetch({}))).toBe('PLUGIN_HTTP_DESTINATION_BLOCKED');
    expect(t8.sent).toHaveLength(0);
    expect(t9.sent).toHaveLength(0);
    expect(t9.audits).toEqual([expect.objectContaining({ outcome: 'blocked', code: 'PLUGIN_HTTP_DESTINATION_BLOCKED', host: 'temporal', address: '172.18.0.4' })]);
  });

  it('follows a same-origin redirect that matches the path template and re-checks the address', async () => {
    const t = setup({
      ops: [{ ...SHIP, path: '/v1/ship/{id}' }],
      responses: [{ status: 302, headers: { location: '/v1/ship/SO-2' } }, { status: 200, body: Buffer.from('{}') }],
    });
    const r = await t.fetch({ pathParams: { id: 'SO-1' } });
    expect(r.status).toBe(200);
    expect(t.sent.map(s => s.url.pathname)).toEqual(['/v1/ship/SO-1', '/v1/ship/SO-2']);
  });

  it('only lets plugins set content-type and accept, and only declared query parameters', async () => {
    const t = setup({ ops: [{ ...SHIP, query: ['ref'] }] });
    expect(await codeOf(t.fetch({ headers: { Authorization: 'Bearer x' } }))).toBe('PLUGIN_HTTP_REQUEST_INVALID');
    expect(await codeOf(t.fetch({ headers: { Host: 'evil' } }))).toBe('PLUGIN_HTTP_REQUEST_INVALID');
    expect(await codeOf(t.fetch({ query: { other: 1 } }))).toBe('PLUGIN_HTTP_REQUEST_INVALID');
    await t.fetch({ query: { ref: 'A 1' }, headers: { accept: 'application/json' } });
    expect(t.sent[0].url.search).toBe('?ref=A+1');
    expect(t.sent[0].headers.accept).toBe('application/json');
  });

  it('limits responses to 1 MB, requires a user who may use the connection, and reports missing credentials', async () => {
    const big = setup({ responses: [{ status: 200, truncated: true, body: Buffer.alloc(10) }] });
    expect(await codeOf(big.fetch({}))).toBe('PLUGIN_HTTP_RESPONSE_TOO_LARGE');
    const denied = setup({ canUse: false });
    expect(await codeOf(denied.fetch({}))).toBe('FORBIDDEN');
    expect(await codeOf(setup().fetch({}, { userId: undefined as unknown as string }))).toBe('FORBIDDEN');
    const noKey = setup({ ops: [{ ...SHIP, auth: { header: 'X-Key', value: '{token}' } }] });
    expect(await codeOf(noKey.fetch({}))).toBe('PLUGIN_HTTP_CREDENTIAL_MISSING');
    expect(denied.sent).toHaveLength(0);
  });

  it('redactSecrets replaces every occurrence', () => {
    expect(redactSecrets('a SECRET b SECRET', ['SECRET'])).toBe('a [REDACTED] b [REDACTED]');
    expect(redactSecrets('abc', ['ab'])).toBe('abc');
  });
});
