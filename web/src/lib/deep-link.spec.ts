import { describe, it } from 'node:test';
import assert from 'node:assert';
import { applyDeepLink, buildDeepLink, MAX_DEEP_LINK_ROUTE_LENGTH, parseDeepLink } from './deep-link';

describe('parseDeepLink（T-P-07）', () => {
  // T-P-07-C01
  it('C01：解析 panel 与编码过的 r', () => {
    assert.deepStrictEqual(parseDeepLink('?panel=u001App&r=%2Fso%2F123'), { panelId: 'u001App', route: '/so/123' });
  });

  // T-P-07-C02
  it('C02：没有 panel、空串时返回 null；超长 r 只丢弃路由', () => {
    assert.strictEqual(parseDeepLink('?r=x'), null);
    assert.strictEqual(parseDeepLink(''), null);
    assert.strictEqual(parseDeepLink('?'), null);
    const long = encodeURIComponent('/' + 'a'.repeat(MAX_DEEP_LINK_ROUTE_LENGTH));
    assert.deepStrictEqual(parseDeepLink(`?panel=a&r=${long}`), { panelId: 'a', route: null });
    const exact = '/' + 'a'.repeat(MAX_DEEP_LINK_ROUTE_LENGTH - 1);
    assert.deepStrictEqual(parseDeepLink(`?panel=a&r=${encodeURIComponent(exact)}`), { panelId: 'a', route: exact });
  });

  it('不带问号、没有 r、未编码的 r、其他参数并存都能解析', () => {
    assert.deepStrictEqual(parseDeepLink('panel=x'), { panelId: 'x', route: null });
    assert.deepStrictEqual(parseDeepLink('?panel=x&r='), { panelId: 'x', route: null });
    assert.deepStrictEqual(parseDeepLink('?foo=1&panel=x&r=/a'), { panelId: 'x', route: '/a' });
  });

  it('非法面板 id 与无法解码的路由', () => {
    assert.strictEqual(parseDeepLink('?panel=%3Cscript%3E'), null);
    assert.strictEqual(parseDeepLink(`?panel=${'a'.repeat(65)}`), null);
    assert.deepStrictEqual(parseDeepLink('?panel=x&r=%E0%A4%A'), { panelId: 'x', route: null });
  });
});

describe('buildDeepLink 与 applyDeepLink（T-P-07）', () => {
  // T-P-07-C03
  it('C03：路由用 encodeURIComponent 编码（空格为 %20）', () => {
    assert.strictEqual(buildDeepLink('a', '/b c'), '?panel=a&r=%2Fb%20c');
    assert.strictEqual(buildDeepLink('a'), '?panel=a');
    assert.strictEqual(buildDeepLink('a', ''), '?panel=a');
    assert.strictEqual(buildDeepLink('a', '/' + 'x'.repeat(MAX_DEEP_LINK_ROUTE_LENGTH)), '?panel=a');
  });

  it('build 与 parse 往返一致', () => {
    const route = '/订单/2026?tab=明细&x=1';
    assert.deepStrictEqual(parseDeepLink(buildDeepLink('soMain', route)), { panelId: 'soMain', route });
  });

  it('applyDeepLink 保留其他参数，替换或清除 panel 与 r', () => {
    assert.strictEqual(applyDeepLink('?m=1&panel=old&r=%2Fx', { panelId: 'Z', route: '/q' }), '?m=1&panel=Z&r=%2Fq');
    assert.strictEqual(applyDeepLink('?m=1&panel=old&r=%2Fx', null), '?m=1');
    assert.strictEqual(applyDeepLink('?panel=old', null), '');
    assert.strictEqual(applyDeepLink('', { panelId: 'X', route: null }), '?panel=X');
  });
});
