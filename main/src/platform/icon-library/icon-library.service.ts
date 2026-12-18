import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { DbService } from '../../db/db.service';

export interface IconPackStyle {
  key: string;
  label?: Record<string, string>;
  index: string;
  sprite?: string;
  spritePattern?: string;
  viewBox?: string;
}

export interface IconPackManifest {
  name?: Record<string, string>;
  styles: IconPackStyle[];
}

interface IndexEntry {
  n: string;
  z?: string;
  c?: number;
}

@Injectable()
export class IconLibraryService {
  private readonly logger = new Logger(IconLibraryService.name);

  constructor(private readonly db: DbService) {}

  /** 当前用户可见的图标库：全局共享 + 自己的私有（私有为后续预留，当前只写全局） */
  async list(userId?: string) {
    const { rows } = await this.db.query(
      `SELECT l.id, l.name, l.zh_name AS "zhName", l.style, l.source_app_id AS "sourceAppId",
              COALESCE(a.name->>'zh', a.name->>'en', a.short_name) AS "sourceAppName",
              l.view_box AS "viewBox", l.svg, l.scope, l.owner_user_id AS "ownerUserId",
              l.created_at AS "createdAt", l.updated_at AS "updatedAt"
       FROM jz_icon_library l
       LEFT JOIN jz_installed_apps a ON a.app_id = l.source_app_id
       WHERE l.scope = 'global' OR (l.scope = 'user' AND l.owner_user_id = $1)
       ORDER BY l.created_at ASC, l.name ASC`,
      [userId || ''],
    );
    return rows;
  }

  /** 已安装且声明了 iconPack 的应用（供选择器「从应用载入」） */
  async listPacks() {
    const { rows } = await this.db.query(
      `SELECT app_id AS "appId", short_name AS "shortName", name, version, manifest,
              extract_dir AS "installDir"
       FROM jz_installed_apps
       WHERE status = 'active'
       ORDER BY installed_at ASC`,
    );
    const out: any[] = [];
    for (const r of rows as any[]) {
      const pack = this.readIconPack(r);
      if (!pack) continue;
      out.push({
        appId: r.appId,
        shortName: r.shortName,
        name: r.name,
        version: r.version,
        iconPack: pack,
        assetsBase: `/api/app-store/apps/${r.appId}/assets/`,
      });
    }
    return out;
  }

  /** iconPack 优先读安装目录的 manifest.json（平台清单校验可能已剥离未知字段） */
  private readIconPack(app: { installDir?: string; manifest?: any }): IconPackManifest | null {
    try {
      if (app.installDir) {
        const p = path.join(path.resolve(app.installDir), 'manifest.json');
        if (fs.existsSync(p)) {
          const m = JSON.parse(fs.readFileSync(p, 'utf-8'));
          if (m?.iconPack && Array.isArray(m.iconPack.styles) && m.iconPack.styles.length) return m.iconPack;
        }
      }
    } catch {}
    const m = app.manifest?.iconPack;
    return m && Array.isArray(m.styles) && m.styles.length ? m : null;
  }

  async remove(id: string) {
    // 只允许删除应用来源图标；系统内置图标不在本表，此处再以 source_app_id 兜底
    const res = await this.db.query(
      `DELETE FROM jz_icon_library WHERE id = $1 AND source_app_id IS NOT NULL`,
      [id],
    );
    if (!res.rowCount) throw new NotFoundException('图标不存在、系统默认不可移除或已移除');
    return { success: true };
  }

  /**
   * 批量卸载应用来源图标（系统默认图标不在本表 + source_app_id IS NOT NULL 双重保护，绝不可删）。
   * 引用处由前端 LibIcon/Icon 回落系统默认图标。
   */
  async batchRemove(ids: string[]) {
    const uniq = Array.from(
      new Set((Array.isArray(ids) ? ids : []).filter((x) => typeof x === 'string' && x.trim().length > 0)),
    );
    if (!uniq.length) throw new BadRequestException('未选择图标');
    if (uniq.length > 1000) throw new BadRequestException('单次最多卸载 1000 个图标');
    const res = await this.db.query(
      `DELETE FROM jz_icon_library
       WHERE id = ANY($1::text[]) AND source_app_id IS NOT NULL
       RETURNING id`,
      [uniq],
    );
    const removedIds: string[] = (res.rows || []).map((r: any) => r.id);
    const removedSet = new Set(removedIds);
    const skipped = uniq.filter((id) => !removedSet.has(id));
    this.logger.log(`icon-library batch-remove: 卸载 ${removedIds.length} 个，跳过 ${skipped.length} 个`);
    return { success: true, removed: removedIds.length, removedIds, skipped };
  }

  /**
   * 从已安装应用的图标包载入一批图标：把 sprite 里的 symbol 内容固化成独立 SVG 存表。
   * 之后与该应用无关——卸载应用不影响已载入图标。
   */
  async importFromApp(appId: string, styleKey: string, names: string[], userId?: string) {
    if (!appId || !styleKey || !Array.isArray(names)) throw new BadRequestException('参数不完整');
    const uniq = Array.from(new Set(names.filter((n) => typeof n === 'string' && n.length > 0))).slice(0, 6000);
    if (!uniq.length) throw new BadRequestException('未选择图标');

    const { rows } = await this.db.query(
      `SELECT app_id AS "appId", version, manifest, extract_dir AS "installDir"
       FROM jz_installed_apps
       WHERE app_id = $1 AND status = 'active'`,
      [appId],
    );
    const app = rows[0];
    if (!app || !app.installDir) throw new NotFoundException('应用未安装或未激活');

    const pack = this.readIconPack({ installDir: app.installDir, manifest: app.manifest });
    const styles = Array.isArray(pack?.styles) ? pack!.styles : [];
    const style = styles.find((s) => s.key === styleKey);
    if (!style) throw new BadRequestException('应用未声明该图标风格');

    const installDir = path.resolve(app.installDir);
    const safeJoin = (rel: string) => {
      const resolved = path.resolve(installDir, rel);
      if (!resolved.startsWith(installDir + path.sep)) throw new BadRequestException('非法资源路径');
      return resolved;
    };

    let index: IndexEntry[] = [];
    try {
      index = JSON.parse(fs.readFileSync(safeJoin(style.index), 'utf-8'));
      if (!Array.isArray(index)) throw new Error('index not array');
    } catch (e: any) {
      throw new BadRequestException('图标索引读取失败: ' + (e?.message || e));
    }
    const entryBy = new Map<string, IndexEntry>();
    for (const e of index) if (e && typeof e.n === 'string') entryBy.set(e.n, e);

    // 按 sprite 文件分组（分层按 c 分片）
    const fileNames = new Map<string, string[]>();
    for (const n of uniq) {
      const e = entryBy.get(n);
      if (!e) continue;
      let rel = style.sprite || '';
      if (style.spritePattern) rel = style.spritePattern.replace('{c}', String(e.c ?? 1));
      if (!rel) continue;
      const list = fileNames.get(rel) || [];
      list.push(n);
      fileNames.set(rel, list);
    }
    if (!fileNames.size) throw new BadRequestException('所选图标不在该风格索引中');

    const symbolRe = /<symbol\b([^>]*)>([\s\S]*?)<\/symbol>/g;
    const rowsOut: {
      id: string; name: string; zhName: string | null; style: string; appId: string;
      viewBox: string; svg: string;
    }[] = [];

    for (const [rel, namesInFile] of fileNames) {
      let txt: string;
      try {
        txt = fs.readFileSync(safeJoin(rel), 'utf-8');
      } catch (e: any) {
        throw new BadRequestException('图标资源读取失败: ' + rel);
      }
      const want = new Set(namesInFile);
      const found = new Map<string, { svg: string; viewBox: string }>();
      symbolRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = symbolRe.exec(txt))) {
        const attrs = m[1];
        const idM = attrs.match(/\bid="([^"]+)"/);
        if (!idM || !want.has(idM[1])) continue;
        const vbM = attrs.match(/\bviewBox="([^"]+)"/);
        found.set(idM[1], { svg: m[2], viewBox: vbM?.[1] || style.viewBox || '0 0 24 24' });
        if (found.size === want.size) break;
      }
      for (const n of namesInFile) {
        const sym = found.get(n);
        if (!sym) continue;
        const e = entryBy.get(n);
        const id = 'i' + crypto.createHash('sha1').update(`${appId}|${styleKey}|${n}`).digest('hex').slice(0, 12);
        rowsOut.push({
          id,
          name: n,
          zhName: e?.z || null,
          style: styleKey,
          appId,
          viewBox: sym.viewBox,
          svg: sym.svg,
        });
      }
    }
    if (!rowsOut.length) throw new BadRequestException('未在应用资源中找到所选图标');

    // 批量 upsert（按 id 幂等：重复载入更新内容）
    const CHUNK = 100;
    for (let i = 0; i < rowsOut.length; i += CHUNK) {
      const part = rowsOut.slice(i, i + CHUNK);
      const values: any[] = [];
      const tuples: string[] = [];
      part.forEach((r, idx) => {
        const b = idx * 8;
        tuples.push(`($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`);
        values.push(r.id, r.name, r.zhName, r.style, r.appId, r.viewBox, r.svg, userId || null);
      });
      await this.db.query(
        `INSERT INTO jz_icon_library
           (id, name, zh_name, style, source_app_id, view_box, svg, created_by)
         VALUES ${tuples.join(',')}
         ON CONFLICT (id) DO UPDATE SET
           name = EXCLUDED.name,
           zh_name = EXCLUDED.zh_name,
           view_box = EXCLUDED.view_box,
           svg = EXCLUDED.svg,
           updated_at = NOW()`,
        values,
      );
    }
    this.logger.log(`icon-library import ${appId}/${styleKey}: ${rowsOut.length} 个`);
    return { success: true, imported: rowsOut.length, ids: rowsOut.map((r) => r.id) };
  }
}
