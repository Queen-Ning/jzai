/**
 * 在父进程中检查 WebAssembly Component 的顶层 import 与 export（MC16，T-P-23）。
 *
 * 只读组件二进制的 section 结构，不执行任何代码：
 * - 前导必须是组件（layer 1），普通 core 模块拒绝（PLUGIN_NOT_COMPONENT）；
 * - 顶层 import 只允许 host ABI v1：名为 jianzhi:plugin/host@1.0.x 的实例，实例中只有 call、http、log
 *   三个函数且签名与 wit/jianzhi-plugin.wit 一致；pure 制品不能有任何 import；
 * - 必须导出函数 run。
 * 不认识的编码一律按不合规处理（宁可拒绝，不做猜测）。runner 转译时还会再核对一遍。
 */
import { HOST_INTERFACE, SandboxArtifactMode } from './sandbox.types';

const COMPONENT_LAYER = 1;

export interface ComponentImport {
  name: string;
  kind: 'instance' | 'func' | 'module' | 'component' | 'value' | 'type' | 'unknown';
  /** 实例 import 中声明的成员名（能解析时） */
  members?: string[];
}

export interface ComponentInspection {
  imports: ComponentImport[];
  exports: Array<{ name: string; sort: string }>;
}

export interface InspectProblem {
  code: 'PLUGIN_NOT_COMPONENT' | 'PLUGIN_IMPORT_NOT_ALLOWED' | 'PLUGIN_EXPORT_MISSING' | 'PLUGIN_ARTIFACT_INVALID';
  message: string;
  imports?: string[];
}

class Reader {
  pos: number;
  constructor(readonly buf: Uint8Array, start = 0, readonly end = buf.length) {
    this.pos = start;
  }
  get done(): boolean {
    return this.pos >= this.end;
  }
  byte(): number {
    if (this.pos >= this.end) throw new Error('unexpected end of section');
    return this.buf[this.pos++];
  }
  peek(): number {
    if (this.pos >= this.end) throw new Error('unexpected end of section');
    return this.buf[this.pos];
  }
  u32(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      const b = this.byte();
      if (shift === 28 && (b & 0x70) !== 0) throw new Error('u32 overflow');
      result |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
      if (shift > 28) throw new Error('u32 too long');
    }
    return result >>> 0;
  }
  /** s33 的非负值（类型索引）；负值返回 null */
  s33(): number | null {
    let result = 0;
    let shift = 0;
    let b: number;
    do {
      b = this.byte();
      result += (b & 0x7f) * 2 ** shift;
      shift += 7;
      if (shift > 35) throw new Error('s33 too long');
    } while (b & 0x80);
    if (shift < 35 && (b & 0x40)) return null;
    return result;
  }
  name(): string {
    const len = this.u32();
    if (this.pos + len > this.end) throw new Error('name out of bounds');
    const text = new TextDecoder('utf-8', { fatal: true }).decode(this.buf.subarray(this.pos, this.pos + len));
    this.pos += len;
    return text;
  }
}

// ── 值类型（只区分 host ABI 需要的几种） ──

type ValType = { prim: string } | { idx: number };
type DefType =
  | { kind: 'func'; params: ValType[]; result: ValType | null }
  | { kind: 'result'; ok: ValType | null; err: ValType | null }
  | { kind: 'other' }
  | { kind: 'instance'; exports: Array<{ name: string; sort: number; typeIdx: number | null }>; types: Array<DefType | null> };

const PRIMITIVES: Record<number, string> = {
  0x7f: 'bool', 0x7e: 's8', 0x7d: 'u8', 0x7c: 's16', 0x7b: 'u16', 0x7a: 's32', 0x79: 'u32',
  0x78: 's64', 0x77: 'u64', 0x76: 'f32', 0x75: 'f64', 0x74: 'char', 0x73: 'string', 0x64: 'error-context',
};

function valType(r: Reader): ValType {
  const b = r.peek();
  if (b >= 0x40 && b <= 0x7f) {
    r.byte();
    const prim = PRIMITIVES[b];
    if (!prim) throw new Error(`unsupported value type 0x${b.toString(16)}`);
    return { prim };
  }
  const idx = r.s33();
  if (idx === null) throw new Error('invalid type index');
  return { idx };
}

function optionalValType(r: Reader): ValType | null {
  const flag = r.byte();
  if (flag === 0x00) return null;
  if (flag === 0x01) return valType(r);
  throw new Error('invalid optional value type');
}

/** 解析 defvaltype、functype（以及在实例类型中解析 instancetype）；其他类型（资源、组件类型等）视为不支持 */
function defType(r: Reader): DefType {
  const tag = r.peek();
  if (tag >= 0x64 && tag <= 0x7f && PRIMITIVES[tag]) {
    r.byte();
    return { kind: 'other' };
  }
  r.byte();
  switch (tag) {
    case 0x40: {
      const count = r.u32();
      const params: ValType[] = [];
      for (let i = 0; i < count; i++) {
        r.name();
        params.push(valType(r));
      }
      const resultTag = r.byte();
      let result: ValType | null;
      if (resultTag === 0x00) result = valType(r);
      else if (resultTag === 0x01 && r.byte() === 0x00) result = null;
      else throw new Error('unsupported function result encoding');
      return { kind: 'func', params, result };
    }
    case 0x6a:
      return { kind: 'result', ok: optionalValType(r), err: optionalValType(r) };
    case 0x72: { // record
      const n = r.u32();
      for (let i = 0; i < n; i++) { r.name(); valType(r); }
      return { kind: 'other' };
    }
    case 0x71: { // variant
      const n = r.u32();
      for (let i = 0; i < n; i++) {
        r.name();
        optionalValType(r);
        if (r.byte() !== 0x00) throw new Error('unsupported variant case');
      }
      return { kind: 'other' };
    }
    case 0x70: // list
    case 0x6b: // option
      valType(r);
      return { kind: 'other' };
    case 0x6f: { // tuple
      const n = r.u32();
      for (let i = 0; i < n; i++) valType(r);
      return { kind: 'other' };
    }
    case 0x6e: // flags
    case 0x6d: { // enum
      const n = r.u32();
      for (let i = 0; i < n; i++) r.name();
      return { kind: 'other' };
    }
    case 0x69: // own
    case 0x68: // borrow
      r.u32();
      return { kind: 'other' };
    case 0x42:
      return instanceType(r);
    default:
      throw new Error(`unsupported type definition 0x${tag.toString(16)}`);
  }
}

function exportName(r: Reader): string {
  const tag = r.byte();
  if (tag === 0x00) return r.name();
  if (tag === 0x01) { // 带版本后缀的名字
    const name = r.name();
    r.name();
    return name;
  }
  throw new Error('unsupported import/export name encoding');
}

/** externdesc：返回种类与（函数、实例时的）类型索引 */
function externDesc(r: Reader): { sort: number; typeIdx: number | null } {
  const sort = r.byte();
  switch (sort) {
    case 0x00:
      if (r.byte() !== 0x11) throw new Error('unsupported core extern');
      return { sort, typeIdx: r.u32() };
    case 0x01:
    case 0x04:
    case 0x05:
      return { sort, typeIdx: r.u32() };
    case 0x02: { // value bound
      const b = r.byte();
      if (b === 0x00) r.u32();
      else valType(r);
      return { sort, typeIdx: null };
    }
    case 0x03: { // type bound
      const b = r.byte();
      if (b === 0x00) return { sort, typeIdx: r.u32() };
      if (b === 0x01) return { sort, typeIdx: null }; // sub resource
      throw new Error('unsupported type bound');
    }
    default:
      throw new Error(`unsupported extern sort 0x${sort.toString(16)}`);
  }
}

function instanceType(r: Reader): DefType {
  const count = r.u32();
  const types: Array<DefType | null> = [];
  const exports: Array<{ name: string; sort: number; typeIdx: number | null }> = [];
  for (let i = 0; i < count; i++) {
    const decl = r.byte();
    if (decl === 0x01) {
      types.push(defType(r));
    } else if (decl === 0x04) {
      const name = exportName(r);
      const ed = externDesc(r);
      exports.push({ name, sort: ed.sort, typeIdx: ed.typeIdx });
      // 导出的类型在实例的类型索引空间中占一个位置
      if (ed.sort === 0x03) types.push(ed.typeIdx !== null ? types[ed.typeIdx] ?? null : null);
    } else {
      // 0x00 core 类型、0x02 别名：host ABI 用不到，不支持
      throw new Error(`unsupported instance declaration 0x${decl.toString(16)}`);
    }
  }
  return { kind: 'instance', exports, types };
}

// ── host ABI v1 的签名 ──

const HOST_FUNCTIONS: Record<string, { params: string[]; result: 'result-string-string' | 'none' }> = {
  call: { params: ['string', 'string'], result: 'result-string-string' },
  http: { params: ['string', 'string', 'string'], result: 'result-string-string' },
  log: { params: ['u8', 'string'], result: 'none' },
};
const HOST_IMPORT_RE = /^jianzhi:plugin\/host@1\.0\.(0|[1-9]\d{0,5})$/;

function resolve(types: Array<DefType | null>, t: ValType): ValType | DefType | null {
  if ('prim' in t) return t;
  return types[t.idx] ?? null;
}

function isPrim(v: ValType | DefType | null, prim: string): boolean {
  return !!v && 'prim' in v && v.prim === prim;
}

function checkHostInstance(inst: Extract<DefType, { kind: 'instance' }>): string | null {
  for (const exp of inst.exports) {
    const spec = HOST_FUNCTIONS[exp.name];
    if (!spec) return `unknown host function ${exp.name}`;
    if (exp.sort !== 0x01 || exp.typeIdx === null) return `host member ${exp.name} is not a function`;
    const fn = inst.types[exp.typeIdx];
    if (!fn || fn.kind !== 'func') return `host function ${exp.name} has an unresolvable type`;
    const params = fn.params.map(p => resolve(inst.types, p));
    if (params.length !== spec.params.length || !params.every((p, i) => isPrim(p, spec.params[i]))) {
      return `host function ${exp.name} has a different signature`;
    }
    if (spec.result === 'none') {
      if (fn.result !== null) return `host function ${exp.name} has a different signature`;
    } else {
      const res = fn.result ? resolve(inst.types, fn.result) : null;
      const ok = res && 'kind' in res && res.kind === 'result'
        && res.ok && isPrim(resolve(inst.types, res.ok), 'string')
        && res.err && isPrim(resolve(inst.types, res.err), 'string');
      if (!ok) return `host function ${exp.name} has a different signature`;
    }
  }
  return null;
}

/**
 * 读出组件的顶层 import 与 export；不是组件或编码无法识别时抛出。
 * 类型索引空间按 section 出现顺序累计（类型 section、类型别名、类型 import 与 export 各占一位）。
 */
export function inspectComponent(bytes: Uint8Array): ComponentInspection & { hostInstances: Map<string, string | null> } {
  if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw Object.assign(new Error('not a WebAssembly binary'), { notComponent: true });
  }
  const layer = bytes[6] | (bytes[7] << 8);
  if (layer !== COMPONENT_LAYER) throw Object.assign(new Error('a core module, not a component'), { notComponent: true });

  const types: Array<DefType | null> = [];
  const imports: ComponentImport[] = [];
  const hostInstances = new Map<string, string | null>();
  const exports: Array<{ name: string; sort: string }> = [];
  // 某个类型 section 中途停止解析后，之后的类型索引不再可靠：之后的实例 import 一律视为无法核对
  let typesReliable = true;
  const top = new Reader(bytes, 8);
  while (!top.done) {
    const id = top.byte();
    const size = top.u32();
    const start = top.pos;
    const end = start + size;
    if (end > bytes.length) throw new Error('section out of bounds');
    const r = new Reader(bytes, start, end);
    switch (id) {
      case 7: { // type
        const n = r.u32();
        for (let i = 0; i < n; i++) {
          const tag = r.peek();
          // 组件类型（0x41）与资源类型（0x3f、0x3e）不展开，只占位
          if (tag === 0x41 || tag === 0x3f || tag === 0x3e) {
            types.push(null);
            if (i < n - 1) typesReliable = false; // 之后的条目无法可靠定位，停止解析本 section
            break;
          }
          types.push(defType(r));
        }
        break;
      }
      case 6: { // alias
        const n = r.u32();
        for (let i = 0; i < n; i++) {
          const sort = r.byte();
          if (sort === 0x00) r.byte();
          const target = r.byte();
          if (target === 0x00 || target === 0x01) { r.u32(); r.name(); } else if (target === 0x02) { r.u32(); r.u32(); } else throw new Error('unsupported alias target');
          if (sort === 0x03) types.push(null);
        }
        break;
      }
      case 10: { // import
        const n = r.u32();
        for (let i = 0; i < n; i++) {
          const name = exportName(r);
          const ed = externDesc(r);
          const kind = ({ 0x00: 'module', 0x01: 'func', 0x02: 'value', 0x03: 'type', 0x04: 'component', 0x05: 'instance' } as const)[ed.sort as 0] ?? 'unknown';
          const item: ComponentImport = { name, kind };
          if (ed.sort === 0x05 && ed.typeIdx !== null) {
            const t = typesReliable ? types[ed.typeIdx] : null;
            if (t && t.kind === 'instance') {
              item.members = t.exports.map(e => e.name);
              hostInstances.set(name, checkHostInstance(t));
            } else {
              hostInstances.set(name, 'instance type cannot be resolved');
            }
          }
          if (ed.sort === 0x03) types.push(ed.typeIdx !== null ? types[ed.typeIdx] ?? null : null);
          imports.push(item);
        }
        break;
      }
      case 11: { // export
        const n = r.u32();
        for (let i = 0; i < n; i++) {
          const name = exportName(r);
          const sortByte = r.byte();
          if (sortByte === 0x00) r.byte();
          r.u32();
          const hasType = r.byte();
          if (hasType === 0x01) externDesc(r);
          else if (hasType !== 0x00) throw new Error('unsupported export encoding');
          const sort = ({ 0x01: 'func', 0x02: 'value', 0x03: 'type', 0x04: 'component', 0x05: 'instance' } as Record<number, string>)[sortByte] ?? 'core';
          exports.push({ name, sort });
          if (sortByte === 0x03) types.push(null);
        }
        break;
      }
      default:
        // 0 custom、1 core 模块、2 core 实例、3 core 类型、4 嵌套组件、5 实例、8 canon、9 start、12 value：
        // 不影响顶层 import 与类型索引（嵌套组件的 import 由本组件提供）
        break;
    }
    top.pos = end;
  }
  return { imports, exports, hostInstances };
}

/** 按制品模式检查组件；合规返回 null */
export function checkComponent(bytes: Uint8Array, mode: SandboxArtifactMode): InspectProblem | null {
  let info: ReturnType<typeof inspectComponent>;
  try {
    info = inspectComponent(bytes);
  } catch (err: any) {
    if (err?.notComponent) return { code: 'PLUGIN_NOT_COMPONENT', message: `artifact is ${err.message}` };
    return { code: 'PLUGIN_ARTIFACT_INVALID', message: `component cannot be inspected: ${err?.message ?? err}` };
  }
  const denied: string[] = [];
  const reasons: string[] = [];
  for (const imp of info.imports) {
    if (mode === 'pure') {
      denied.push(imp.name);
      continue;
    }
    if (imp.kind !== 'instance' || !HOST_IMPORT_RE.test(imp.name)) {
      denied.push(imp.name);
      continue;
    }
    const problem = info.hostInstances.get(imp.name);
    if (problem) {
      denied.push(imp.name);
      reasons.push(problem);
    }
  }
  if (denied.length > 0) {
    const why = mode === 'pure'
      ? 'pure artifacts must not import anything'
      : `only ${HOST_INTERFACE}@1.0.x (call, http, log) may be imported${reasons.length ? ` (${reasons.join('; ')})` : ''}`;
    return { code: 'PLUGIN_IMPORT_NOT_ALLOWED', message: `imports not allowed: ${denied.join(', ')}; ${why}`, imports: denied };
  }
  if (!info.exports.some(e => e.name === 'run' && e.sort === 'func')) {
    return { code: 'PLUGIN_EXPORT_MISSING', message: 'component must export function run(entry: string, input: string) -> result<string, string>' };
  }
  return null;
}
