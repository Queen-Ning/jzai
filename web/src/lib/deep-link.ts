/**
 * 面板深链（MC06）：地址栏 `?panel=<面板 id>&r=<面板内路由>`。
 *
 * - panel：面板 id（只允许字母、数字、下划线与连字符，最长 64）；
 * - r：面板内路由，encodeURIComponent 编码，解码后最长 512 个字符；超长或无法解码时丢弃路由，只保留面板。
 * 宿主只用 history.replaceState 写地址栏，不新增历史记录。
 */

export const DEEP_LINK_PANEL_PARAM = 'panel';
export const DEEP_LINK_ROUTE_PARAM = 'r';
export const MAX_DEEP_LINK_ROUTE_LENGTH = 512;

const PANEL_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;

export interface DeepLink {
  panelId: string;
  route: string | null;
}

/** 路由是否可用作深链（字符串且不超过 512 个字符） */
export function isValidDeepLinkRoute(route: unknown): route is string {
  return typeof route === 'string' && route.length <= MAX_DEEP_LINK_ROUTE_LENGTH;
}

/** 解析查询串（可带或不带开头的 ?）；没有合法的 panel 参数时返回 null */
export function parseDeepLink(search: string): DeepLink | null {
  const query = (search ?? '').replace(/^\?/, '');
  if (!query) return null;
  let panelRaw: string | null = null;
  let routeRaw: string | null = null;
  for (const part of query.split('&')) {
    const eq = part.indexOf('=');
    const key = safeDecode(eq < 0 ? part : part.slice(0, eq));
    const value = eq < 0 ? '' : part.slice(eq + 1);
    if (key === DEEP_LINK_PANEL_PARAM && panelRaw === null) panelRaw = value;
    else if (key === DEEP_LINK_ROUTE_PARAM && routeRaw === null) routeRaw = value;
  }
  const panelId = panelRaw === null ? null : safeDecode(panelRaw);
  if (!panelId || !PANEL_ID_RE.test(panelId)) return null;
  const decodedRoute = routeRaw === null || routeRaw === '' ? null : safeDecode(routeRaw);
  const route = decodedRoute !== null && isValidDeepLinkRoute(decodedRoute) ? decodedRoute : null;
  return { panelId, route };
}

/** 生成查询串：`?panel=<id>`，有路由时追加 `&r=<encodeURIComponent(路由)>`；超长路由不写入 */
export function buildDeepLink(panelId: string, route?: string | null): string {
  const base = `?${DEEP_LINK_PANEL_PARAM}=${encodeURIComponent(panelId)}`;
  if (!route || !isValidDeepLinkRoute(route)) return base;
  return `${base}&${DEEP_LINK_ROUTE_PARAM}=${encodeURIComponent(route)}`;
}

/**
 * 在现有查询串上设置或清除深链参数，保留其他参数及其原始编码。
 * link 为 null 时移除 panel 与 r。返回值带开头的 ?，没有参数时返回空串。
 */
export function applyDeepLink(search: string, link: DeepLink | null): string {
  const query = (search ?? '').replace(/^\?/, '');
  const kept = query
    ? query.split('&').filter(part => {
      if (!part) return false;
      const eq = part.indexOf('=');
      const key = safeDecode(eq < 0 ? part : part.slice(0, eq));
      return key !== DEEP_LINK_PANEL_PARAM && key !== DEEP_LINK_ROUTE_PARAM;
    })
    : [];
  const parts = [...kept];
  if (link && PANEL_ID_RE.test(link.panelId)) parts.push(buildDeepLink(link.panelId, link.route).slice(1));
  return parts.length ? `?${parts.join('&')}` : '';
}

function safeDecode(value: string): string | null {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return null;
  }
}
