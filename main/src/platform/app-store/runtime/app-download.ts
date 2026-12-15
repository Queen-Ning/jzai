/**
 * 应用的一次性公开下载（47 T-A-19）：manifest 的 downloads.handler 返回值的解析与响应头。
 * 路由见 AppStoreController.downloadFile：GET /api/app-store/apps/:appId/downloads/:token。
 */

/** 票据：字母、数字、_ 与 -，16 至 128 个字符（不合格式时不调用应用，直接 404） */
export const DOWNLOAD_TOKEN_FORMAT = /^[A-Za-z0-9_-]{16,128}$/;
/** 单个下载文件的上限（整个结果经 RPC 一次传回，不流式） */
export const DOWNLOAD_MAX_BYTES = 32 * 1024 * 1024;

export interface AppDownloadFile {
  data: Buffer;
  contentType: string;
  filename: string;
}

/** 内容类型只接受 type/subtype（可带参数）形式，否则用 application/octet-stream */
const CONTENT_TYPE =
  /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+(;\s*[A-Za-z0-9_.-]+=[A-Za-z0-9_.-]+)*$/;

function toBuffer(data: unknown): Buffer | undefined {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof Uint8Array)
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  // 经 JSON 序列化过的 Buffer（{ type: 'Buffer', data: number[] }）
  const json = data as { type?: unknown; data?: unknown } | null;
  if (
    json &&
    typeof json === 'object' &&
    json.type === 'Buffer' &&
    Array.isArray(json.data)
  ) {
    return Buffer.from(json.data as number[]);
  }
  // base64 文本
  if (typeof data === 'string' && /^[A-Za-z0-9+/]*={0,2}$/.test(data))
    return Buffer.from(data, 'base64');
  return undefined;
}

/** 文件名只留安全字符（防止响应头注入），为空时用 download */
export function safeFilename(name: unknown): string {
  const cleaned =
    typeof name === 'string'
      ? name
          .replace(/[^A-Za-z0-9._-]/g, '_')
          .replace(/^\.+/, '')
          .slice(0, 120)
      : '';
  return cleaned || 'download';
}

/** 解析 handler 的返回值；不合形式时返回 undefined（路由按 502 处理） */
export function parseDownloadResult(out: unknown): AppDownloadFile | undefined {
  if (!out || typeof out !== 'object') return undefined;
  const r = out as Record<string, unknown>;
  const data = toBuffer(r.data);
  if (!data || data.length > DOWNLOAD_MAX_BYTES) return undefined;
  const contentType =
    typeof r.contentType === 'string' && CONTENT_TYPE.test(r.contentType)
      ? r.contentType
      : 'application/octet-stream';
  return { data, contentType, filename: safeFilename(r.filename) };
}

/** 下载的响应头：附件、不缓存、不嗅探类型 */
export function downloadHeaders(file: AppDownloadFile): Record<string, string> {
  return {
    'Content-Type': file.contentType,
    'Content-Disposition': `attachment; filename="${file.filename}"`,
    'Content-Length': String(file.data.length),
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  };
}
