/**
 * 首方门面 appstore:host 的组织查询（企业套件 48 T-W-02：运行时流程的审批人规则与选人控件）。只读；不按应用划分（组织是全企业的）。
 * - listOrgUsers：按指定用户、角色（jz_users.role_id）、岗位（jz_user_profiles.position）、部门（成员或负责人，可含下级部门、可向上第 N 级）
 *   取并集，可再限定在某些部门内、某些用户中（among，判断某人是否符合条件用）；排除停用与 OEM 影子用户；按用户 id 排序，最多 500 人。
 * - managerChains：第 1 至 N 级上级（每一级同 listUserManagers：资料中的上级，没有时为部门负责人，本人是负责人时为上级部门负责人），
 *   到顶或出现环时停止。
 * - searchOrg：按关键字查用户、角色、部门、岗位（分页、给出总数），或按编号取名称（选人控件回显，用户带是否在用）。
 * 部门负责人有两种登记方式：jz_departments.head_user_id 与成员角色 head（与 listUserManagers 一致）。
 */
import { BadRequestException } from '@nestjs/common';

interface Db {
  query(sql: string, params?: unknown[]): Promise<{ rows: any[] }>;
}

export const ORG_USERS_LIMIT = 500;
/** 每类条件最多的项数 */
export const ORG_SELECTOR_LIMIT = 100;
export const ORG_DEPARTMENT_LEVELS = 10;
export const MANAGER_CHAIN_USERS_LIMIT = 100;
export const MANAGER_CHAIN_DEPTH_LIMIT = 10;
export const ORG_SEARCH_DEFAULT_LIMIT = 20;
export const ORG_SEARCH_LIMIT = 100;
const ORG_SEARCH_OFFSET_LIMIT = 10_000;
const ID_MAX = 100;
const KEYWORD_MAX = 50;

export interface OrgDepartmentSelector {
  id: string;
  /** 含下级部门（递归） */
  includeSub?: boolean;
  /** true 时取负责人，否则取成员（含负责人） */
  heads?: boolean;
  /** 先向上第 N 级部门（0 为本部门）；不够 N 级时没有人 */
  up?: number;
}

export interface OrgUsersQuery {
  userIds?: string[];
  roleIds?: string[];
  positions?: string[];
  departments?: OrgDepartmentSelector[];
  /** 只保留属于这些部门（includeSub 时含下级）的用户 */
  within?: { departmentIds: string[]; includeSub?: boolean };
  /** 只保留这些用户（企业套件 48 T-W-03：判断某人是否为可发起人） */
  among?: string[];
}

export interface OrgUsers {
  userIds: string[];
  /** 超过 500 人时为 true，userIds 只含前 500 个（按用户 id 排序） */
  truncated: boolean;
}

export type OrgKind = 'user' | 'role' | 'department' | 'position';

export interface OrgSearchQuery {
  kind: OrgKind;
  keyword?: string;
  /** 按编号取（岗位的编号即岗位名称）；给出时不看 keyword 与分页，最多 100 个 */
  ids?: string[];
  limit?: number;
  offset?: number;
}

export interface OrgEntry {
  id: string;
  name: string;
  /** 用户：岗位 */
  position?: string | null;
  /** 用户：所属部门 */
  departmentIds?: string[];
  /** 用户：是否在用（按编号取时可能是停用的） */
  active?: boolean;
  /** 部门：上级部门 */
  parentId?: string | null;
  /** 角色：说明 */
  description?: string | null;
  /** 岗位：在用的人数 */
  userCount?: number;
}

export interface OrgSearchResult {
  items: OrgEntry[];
  /** 符合条件的总数（按编号取时为找到的个数） */
  total: number;
}

const bad = (msg: string) => new BadRequestException(msg);

function strings(v: unknown, name: string, max = ORG_SELECTOR_LIMIT): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== 'string' || !x.length || x.length > ID_MAX)) throw bad(`${name} must be an array of non-empty strings (at most ${ID_MAX} characters)`);
  const out = [...new Set(v as string[])];
  if (out.length > max) throw bad(`At most ${max} ${name}`);
  return out;
}

function level(v: unknown, name: string): number {
  if (v === undefined || v === null) return 0;
  if (!Number.isInteger(v) || (v as number) < 0 || (v as number) > ORG_DEPARTMENT_LEVELS) throw bad(`${name} must be an integer between 0 and ${ORG_DEPARTMENT_LEVELS}`);
  return v as number;
}

function normalizeQuery(q: OrgUsersQuery) {
  if (!q || typeof q !== 'object') throw bad('query must be an object');
  const userIds = strings(q.userIds, 'userIds');
  const roleIds = strings(q.roleIds, 'roleIds');
  const positions = strings(
    Array.isArray(q.positions) ? q.positions.map(p => (typeof p === 'string' ? p.trim() : p)) : q.positions,
    'positions',
  );
  if (q.departments !== undefined && !Array.isArray(q.departments)) throw bad('departments must be an array');
  const departments = (q.departments ?? []).map((d, i) => {
    if (!d || typeof d !== 'object' || typeof d.id !== 'string' || !d.id.length || d.id.length > ID_MAX) throw bad(`departments[${i}].id must be a non-empty string`);
    return { id: d.id, include_sub: d.includeSub === true, heads: d.heads === true, up: level(d.up, `departments[${i}].up`) };
  });
  if (departments.length > ORG_SELECTOR_LIMIT) throw bad(`At most ${ORG_SELECTOR_LIMIT} departments`);
  let within: { ids: string[]; includeSub: boolean } | null = null;
  if (q.within !== undefined && q.within !== null) {
    if (typeof q.within !== 'object') throw bad('within must be an object');
    within = { ids: strings(q.within.departmentIds, 'within.departmentIds'), includeSub: q.within.includeSub === true };
  }
  const among = q.among === undefined || q.among === null ? null : strings(q.among, 'among');
  if (!userIds.length && !roleIds.length && !positions.length && !departments.length) {
    throw bad('At least one of userIds, roleIds, positions or departments is required');
  }
  return { userIds, roleIds, positions, departments, within, among };
}

/** 按条件列用户（并集，再按 within 过滤） */
export async function listOrgUsers(db: Db, query: OrgUsersQuery): Promise<OrgUsers & { query: ReturnType<typeof normalizeQuery> }> {
  const q = normalizeQuery(query);
  const { rows } = await db.query(
    `WITH RECURSIVE
     sel AS (
       SELECT x.id, x.include_sub, x.heads, x.up, row_number() OVER () AS n
       FROM jsonb_to_recordset($4::jsonb) AS x(id text, include_sub boolean, heads boolean, up int)
     ),
     walk AS (
       SELECT s.n, s.id AS dept_id, 0 AS lvl FROM sel s
       UNION ALL
       SELECT w.n, d.parent_id, w.lvl + 1 FROM walk w
         JOIN sel s ON s.n = w.n
         JOIN jz_departments d ON d.id = w.dept_id
       WHERE w.lvl < s.up AND d.parent_id IS NOT NULL
     ),
     targets AS (
       SELECT w.dept_id, s.include_sub, s.heads FROM walk w JOIN sel s ON s.n = w.n WHERE w.lvl = s.up
     ),
     expanded(dept_id, include_sub, heads) AS (
       SELECT dept_id, include_sub, heads FROM targets
       UNION
       SELECT d.id, e.include_sub, e.heads FROM expanded e JOIN jz_departments d ON d.parent_id = e.dept_id WHERE e.include_sub
     ),
     heads AS (
       SELECT id AS dept_id, head_user_id AS user_id FROM jz_departments WHERE head_user_id IS NOT NULL
       UNION
       SELECT department_id, user_id FROM jz_department_members WHERE role = 'head'
     ),
     picked AS (
       SELECT unnest($1::text[]) AS user_id
       UNION SELECT u.id FROM jz_users u WHERE u.role_id = ANY($2::text[])
       UNION SELECT p.user_id FROM jz_user_profiles p WHERE btrim(p.position) = ANY($3::text[])
       UNION SELECT m.user_id FROM expanded e JOIN jz_department_members m ON m.department_id = e.dept_id WHERE NOT e.heads
       UNION SELECT h.user_id FROM expanded e JOIN heads h ON h.dept_id = e.dept_id
     ),
     within_d(id) AS (
       SELECT unnest($5::text[])
       UNION
       SELECT d.id FROM within_d w JOIN jz_departments d ON d.parent_id = w.id WHERE $6::boolean
     )
     SELECT u.id FROM picked p JOIN jz_users u ON u.id = p.user_id
     WHERE u.status <> 'disabled' AND NOT COALESCE(u.is_oem_shadow, FALSE)
       AND ($7::boolean IS NOT TRUE OR EXISTS (
         SELECT 1 FROM jz_department_members m JOIN within_d w ON w.id = m.department_id WHERE m.user_id = u.id
       ) OR EXISTS (
         SELECT 1 FROM jz_departments hd JOIN within_d w ON w.id = hd.id WHERE hd.head_user_id = u.id
       ))
       AND ($8::text[] IS NULL OR u.id = ANY($8::text[]))
     ORDER BY u.id
     LIMIT ${ORG_USERS_LIMIT + 1}`,
    [q.userIds, q.roleIds, q.positions, JSON.stringify(q.departments), q.within?.ids ?? [], q.within?.includeSub ?? false, q.within !== null, q.among],
  );
  const truncated = rows.length > ORG_USERS_LIMIT;
  return { userIds: rows.slice(0, ORG_USERS_LIMIT).map((r: { id: string }) => r.id), truncated, query: q };
}

/**
 * 一批用户的直接上级（listUserManagers 的规则，不做参数检查、不写审计）：资料中的上级优先；没有时为所在部门的负责人（不含本人）；
 * 本人是负责人时为上级部门的负责人。只含在用的用户
 */
export async function managersOf(db: Db, ids: string[]): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = Object.fromEntries(ids.map(id => [id, [] as string[]]));
  if (!ids.length) return out;
  const { rows } = await db.query(
    `WITH u AS (SELECT unnest($1::text[]) AS user_id),
     heads AS (
       SELECT d.id AS dept_id, d.parent_id, d.head_user_id AS head FROM jz_departments d WHERE d.head_user_id IS NOT NULL
       UNION
       SELECT d.id, d.parent_id, m.user_id FROM jz_departments d
         JOIN jz_department_members m ON m.department_id = d.id AND m.role = 'head'
     ),
     profile AS (
       SELECT u.user_id, p.manager_id AS manager, 1 AS rank FROM u
         JOIN jz_user_profiles p ON p.user_id = u.user_id WHERE p.manager_id IS NOT NULL AND p.manager_id <> u.user_id
     ),
     dept AS (
       SELECT u.user_id, h.head AS manager, 2 AS rank FROM u
         JOIN jz_department_members dm ON dm.user_id = u.user_id
         JOIN heads h ON h.dept_id = dm.department_id WHERE h.head <> u.user_id
     ),
     parent AS (
       SELECT u.user_id, ph.head AS manager, 3 AS rank FROM u
         JOIN heads own ON own.head = u.user_id
         JOIN heads ph ON ph.dept_id = own.parent_id WHERE ph.head <> u.user_id
     ),
     c AS (SELECT * FROM profile UNION ALL SELECT * FROM dept UNION ALL SELECT * FROM parent)
     SELECT c.user_id, c.manager, c.rank FROM c JOIN jz_users mu ON mu.id = c.manager
     WHERE mu.status <> 'disabled'
     ORDER BY c.user_id, c.rank, c.manager`,
    [ids],
  );
  const best = new Map<string, number>();
  for (const r of rows as Array<{ user_id: string; manager: string; rank: number }>) {
    const rank = Number(r.rank);
    const top = best.get(r.user_id);
    if (top !== undefined && rank > top) continue;
    best.set(r.user_id, rank);
    if (!out[r.user_id].includes(r.manager)) out[r.user_id].push(r.manager);
  }
  return out;
}

export function checkUserIds(userIds: unknown, limit: number): string[] {
  if (!Array.isArray(userIds) || userIds.some(id => typeof id !== 'string')) throw bad('userIds must be an array of strings');
  const ids = [...new Set(userIds as string[])];
  if (ids.length > limit) throw bad(`At most ${limit} users per call`);
  return ids;
}

/**
 * 第 1 至 depth 级上级：levels[0] 为直接上级，levels[k] 为 levels[k-1] 中各人的上级的并集（去掉链上已出现的人与本人）；
 * 某一级为空时停止（不写空的级）
 */
export async function managerChains(db: Db, userIds: unknown, depth: unknown): Promise<Record<string, string[][]>> {
  const ids = checkUserIds(userIds, MANAGER_CHAIN_USERS_LIMIT);
  if (!Number.isInteger(depth) || (depth as number) < 1 || (depth as number) > MANAGER_CHAIN_DEPTH_LIMIT) {
    throw bad(`depth must be an integer between 1 and ${MANAGER_CHAIN_DEPTH_LIMIT}`);
  }
  const out: Record<string, string[][]> = Object.fromEntries(ids.map(id => [id, [] as string[][]]));
  const seen = new Map<string, Set<string>>(ids.map(id => [id, new Set([id])]));
  let frontier = new Map<string, string[]>(ids.map(id => [id, [id]]));
  const known = new Map<string, string[]>();
  for (let k = 0; k < (depth as number) && frontier.size; k++) {
    const ask = [...new Set([...frontier.values()].flat())].filter(u => !known.has(u));
    if (ask.length) for (const [u, m] of Object.entries(await managersOf(db, ask))) known.set(u, m);
    const next = new Map<string, string[]>();
    for (const [user, from] of frontier) {
      const chain = seen.get(user)!;
      const lvl = [...new Set(from.flatMap(f => known.get(f) ?? []))].filter(m => !chain.has(m)).sort();
      if (!lvl.length) continue;
      lvl.forEach(m => chain.add(m));
      out[user].push(lvl);
      next.set(user, lvl);
    }
    frontier = next;
  }
  return out;
}

const likePattern = (keyword: string) => `%${keyword.replace(/[\\%_]/g, m => `\\${m}`)}%`;

export function normalizeSearch(q: OrgSearchQuery) {
  if (!q || typeof q !== 'object') throw bad('query must be an object');
  if (!['user', 'role', 'department', 'position'].includes(q.kind)) throw bad('kind must be one of user, role, department, position');
  if (q.keyword !== undefined && q.keyword !== null && typeof q.keyword !== 'string') throw bad('keyword must be a string');
  const keyword = (q.keyword ?? '').trim();
  if (keyword.length > KEYWORD_MAX) throw bad(`keyword must be at most ${KEYWORD_MAX} characters`);
  const ids = q.ids === undefined || q.ids === null ? null : strings(q.ids, 'ids', ORG_SEARCH_LIMIT);
  const limit = q.limit ?? ORG_SEARCH_DEFAULT_LIMIT;
  if (!Number.isInteger(limit) || limit < 1 || limit > ORG_SEARCH_LIMIT) throw bad(`limit must be an integer between 1 and ${ORG_SEARCH_LIMIT}`);
  const offset = q.offset ?? 0;
  if (!Number.isInteger(offset) || offset < 0 || offset > ORG_SEARCH_OFFSET_LIMIT) throw bad(`offset must be an integer between 0 and ${ORG_SEARCH_OFFSET_LIMIT}`);
  return { kind: q.kind, keyword, ids, limit, offset };
}

/** 按关键字查（分页）或按编号取 */
export async function searchOrg(db: Db, query: OrgSearchQuery): Promise<OrgSearchResult & { query: ReturnType<typeof normalizeSearch> }> {
  const q = normalizeSearch(query);
  const like = q.keyword ? likePattern(q.keyword) : null;
  const page = q.ids ? '' : `LIMIT ${q.limit} OFFSET ${q.offset}`;
  let rows: any[];
  switch (q.kind) {
    case 'user':
      ({ rows } = await db.query(
        `SELECT u.id, u.name, u.status, NULLIF(btrim(p.position), '') AS position,
                COALESCE((SELECT array_agg(m.department_id ORDER BY m.department_id) FROM jz_department_members m WHERE m.user_id = u.id), '{}') AS department_ids,
                COUNT(*) OVER () AS total
         FROM jz_users u LEFT JOIN jz_user_profiles p ON p.user_id = u.id
         WHERE NOT COALESCE(u.is_oem_shadow, FALSE)
           AND (CASE WHEN $1::text[] IS NOT NULL THEN u.id = ANY($1::text[])
                ELSE u.status <> 'disabled' AND ($2::text IS NULL OR u.name ILIKE $2 ESCAPE '\\' OR u.username ILIKE $2 ESCAPE '\\') END)
         ORDER BY u.name, u.id ${page}`,
        [q.ids, like],
      ));
      return {
        items: rows.map(r => ({ id: r.id, name: r.name, position: r.position ?? null, departmentIds: r.department_ids ?? [], active: r.status !== 'disabled' })),
        total: rows.length ? Number(rows[0].total) : 0,
        query: q,
      };
    case 'role':
      ({ rows } = await db.query(
        `SELECT r.id, r.name, NULLIF(r.description, '') AS description, COUNT(*) OVER () AS total FROM jz_roles r
         WHERE (CASE WHEN $1::text[] IS NOT NULL THEN r.id = ANY($1::text[])
                ELSE $2::text IS NULL OR r.name ILIKE $2 ESCAPE '\\' OR r.id ILIKE $2 ESCAPE '\\' END)
         ORDER BY r.name, r.id ${page}`,
        [q.ids, like],
      ));
      return { items: rows.map(r => ({ id: r.id, name: r.name, description: r.description ?? null })), total: rows.length ? Number(rows[0].total) : 0, query: q };
    case 'department':
      ({ rows } = await db.query(
        `SELECT d.id, d.name, d.parent_id, COUNT(*) OVER () AS total FROM jz_departments d
         WHERE (CASE WHEN $1::text[] IS NOT NULL THEN d.id = ANY($1::text[])
                ELSE $2::text IS NULL OR d.name ILIKE $2 ESCAPE '\\' END)
         ORDER BY d.sort_order NULLS LAST, d.name, d.id ${page}`,
        [q.ids, like],
      ));
      return { items: rows.map(r => ({ id: r.id, name: r.name, parentId: r.parent_id ?? null })), total: rows.length ? Number(rows[0].total) : 0, query: q };
    case 'position':
      ({ rows } = await db.query(
        `SELECT x.position, x.n, COUNT(*) OVER () AS total FROM (
           SELECT btrim(p.position) AS position, COUNT(*) AS n FROM jz_user_profiles p JOIN jz_users u ON u.id = p.user_id
           WHERE u.status <> 'disabled' AND NOT COALESCE(u.is_oem_shadow, FALSE) AND NULLIF(btrim(p.position), '') IS NOT NULL
           GROUP BY btrim(p.position)
         ) x
         WHERE (CASE WHEN $1::text[] IS NOT NULL THEN x.position = ANY($1::text[])
                ELSE $2::text IS NULL OR x.position ILIKE $2 ESCAPE '\\' END)
         ORDER BY x.position ${page}`,
        [q.ids, like],
      ));
      return { items: rows.map(r => ({ id: r.position, name: r.position, userCount: Number(r.n) })), total: rows.length ? Number(rows[0].total) : 0, query: q };
  }
}
