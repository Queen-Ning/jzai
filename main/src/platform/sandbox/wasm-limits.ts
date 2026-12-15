/**
 * 给 core 模块定义的线性内存与表加上限（MC16，T-P-23）。
 *
 * V8 没有按调用设置内存上限的接口，但会遵守模块声明的 maximum：把每个定义的内存的 maximum
 * 改为 min(原值, 上限页数)，memory.grow 超过上限时返回 -1（插件通常随即 trap）。
 * 表的元素数同样封顶。共享内存（线程）、memory64 与自定义页大小不支持，直接拒绝。
 * 只改写 memory（5）与 table（4）两个 section，其余字节原样保留。
 */

export const WASM_PAGE_BYTES = 65536;
export const MAX_TABLE_ELEMENTS = 100_000;

export class WasmLimitError extends Error {
  constructor(readonly code: 'PLUGIN_MEMORY_TOO_LARGE' | 'PLUGIN_ARTIFACT_INVALID', message: string) {
    super(message);
    this.name = 'WasmLimitError';
  }
}

function readU32(buf: Uint8Array, pos: number): [number, number] {
  let result = 0;
  let shift = 0;
  for (;;) {
    if (pos >= buf.length) throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', 'unexpected end of module');
    const b = buf[pos++];
    result |= (b & 0x7f) << shift;
    if ((b & 0x80) === 0) break;
    shift += 7;
    if (shift > 28) throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', 'u32 too long');
  }
  return [result >>> 0, pos];
}

function encodeU32(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v) b |= 0x80;
    out.push(b);
  } while (v);
  return out;
}

/** 读 limits：返回 [min, max|null, 下一个位置]；不支持的标志抛错 */
function readLimits(buf: Uint8Array, pos: number, what: string): [number, number | null, number] {
  const flags = buf[pos++];
  if (flags & ~0x01) {
    throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', `${what} uses unsupported features (flags 0x${flags.toString(16)}: shared, 64-bit or custom page size)`);
  }
  let min: number;
  let max: number | null = null;
  [min, pos] = readU32(buf, pos);
  if (flags & 0x01) [max, pos] = readU32(buf, pos);
  return [min, max, pos];
}

export interface CoreModuleLimits {
  memoryBytes: number;
  maxTableElements?: number;
}

export interface CappedModule {
  bytes: Uint8Array;
  /** 本模块定义的内存数（不含导入的） */
  memories: number;
}

/** 返回封顶后的模块字节；min 已超过上限时抛 PLUGIN_MEMORY_TOO_LARGE */
export function capCoreModule(bytes: Uint8Array, limits: CoreModuleLimits): CappedModule {
  if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d
    || bytes[4] !== 0x01 || bytes[5] !== 0x00 || bytes[6] !== 0x00 || bytes[7] !== 0x00) {
    throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', 'not a core WebAssembly module (version 1)');
  }
  const maxPages = Math.max(1, Math.floor(limits.memoryBytes / WASM_PAGE_BYTES));
  const maxElements = limits.maxTableElements ?? MAX_TABLE_ELEMENTS;
  const parts: Uint8Array[] = [bytes.subarray(0, 8)];
  let memories = 0;
  let pos = 8;
  while (pos < bytes.length) {
    const id = bytes[pos];
    const [size, start] = readU32(bytes, pos + 1);
    const end = start + size;
    if (end > bytes.length) throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', 'section out of bounds');
    if (id === 5) {
      let [count, q] = readU32(bytes, start);
      const body = [...encodeU32(count)];
      for (let i = 0; i < count; i++) {
        let min: number;
        let max: number | null;
        [min, max, q] = readLimits(bytes, q, 'memory');
        if (min > maxPages) {
          throw new WasmLimitError('PLUGIN_MEMORY_TOO_LARGE',
            `initial memory ${min} pages exceeds the limit of ${maxPages} pages (${limits.memoryBytes} bytes)`);
        }
        body.push(0x01, ...encodeU32(min), ...encodeU32(max === null ? maxPages : Math.min(max, maxPages)));
      }
      if (q !== end) throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', 'malformed memory section');
      memories += count;
      parts.push(Uint8Array.from([5, ...encodeU32(body.length), ...body]));
    } else if (id === 4) {
      let [count, q] = readU32(bytes, start);
      const body = [...encodeU32(count)];
      for (let i = 0; i < count; i++) {
        let refType = bytes[q++];
        const typeBytes = [refType];
        if (refType === 0x40) {
          // table with initializer expression: 0x40 0x00 reftype limits expr —— 不支持
          throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', 'table initializer expressions are not supported');
        }
        if (refType === 0x63 || refType === 0x64) {
          // (ref null ht) / (ref ht)：堆类型为一个 s33
          let b: number;
          do { b = bytes[q++]; typeBytes.push(b); } while (b & 0x80);
          refType = 0;
        }
        let min: number;
        let max: number | null;
        [min, max, q] = readLimits(bytes, q, 'table');
        if (min > maxElements) {
          throw new WasmLimitError('PLUGIN_MEMORY_TOO_LARGE', `initial table size ${min} exceeds ${maxElements} elements`);
        }
        body.push(...typeBytes, 0x01, ...encodeU32(min), ...encodeU32(max === null ? maxElements : Math.min(max, maxElements)));
      }
      if (q !== end) throw new WasmLimitError('PLUGIN_ARTIFACT_INVALID', 'malformed table section');
      parts.push(Uint8Array.from([4, ...encodeU32(body.length), ...body]));
    } else {
      parts.push(bytes.subarray(pos, end));
    }
    pos = end;
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.length;
  }
  return { bytes: out, memories };
}
