/**
 * 组件转译（runner 进程内）：用随主台发行的 js-component-bindgen（jco-transpile 0.22.0，本身是
 * 运行在 V8 中的 WebAssembly 组件）把插件组件转成 core 模块与 instantiation 模式的绑定代码。
 * 转译器只拿到内存中的字节；它需要的 WASI 接口由 vendor/.../wasi-stub.mjs 提供（无文件、无环境变量）。
 */
import * as path from 'path';
import { pathToFileURL } from 'url';

export const VENDOR_DIR = path.join(__dirname, 'vendor', 'jco-transpile-0.22.0');

interface Transpiled {
  files: Array<[string, Uint8Array]>;
  imports: string[];
  exports: Array<[string, 'function' | 'instance']>;
}

interface TranspilerModule {
  generate(component: Uint8Array, options: Record<string, unknown>): Transpiled;
  $init: Promise<void>;
}

let loading: Promise<TranspilerModule> | undefined;

/** 保留真实的动态 import（转译器是 ES 模块） */
const importEsm = (specifier: string): Promise<any> => import(specifier);

export function loadTranspiler(): Promise<TranspilerModule> {
  if (!loading) {
    loading = (async () => {
      const mod = (await importEsm(pathToFileURL(path.join(VENDOR_DIR, 'js-component-bindgen-component.mjs')).href)) as TranspilerModule;
      await mod.$init;
      return mod;
    })();
    loading.catch(() => { loading = undefined; });
  }
  return loading;
}

export interface TranspileResult {
  glue: string;
  coreModules: Array<[string, Uint8Array]>;
  imports: string[];
  exports: Array<[string, string]>;
  /** 绑定代码从 host 接口解构出的函数名 */
  hostFunctions: string[];
}

export class TranspileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TranspileError';
  }
}

const HOST_DESTRUCTURE_RE = /const \{([^}]*)\} = imports\["jianzhi:plugin\/host"\];/g;

export async function transpileComponent(bytes: Uint8Array): Promise<TranspileResult> {
  const transpiler = await loadTranspiler();
  let out: Transpiled;
  try {
    out = transpiler.generate(bytes, {
      name: 'plugin',
      instantiation: { tag: 'sync' },
      noTypescript: true,
      noNodejsCompat: true,
      // 0：core 模块全部作为独立文件输出，绑定代码中不内嵌 wasm
      base64Cutoff: 0,
      tlaCompat: false,
      noNamespacedExports: true,
    });
  } catch (err: any) {
    const detail = typeof err?.payload === 'string' ? err.payload : err?.message ?? String(err);
    throw new TranspileError(String(detail).split('\n').slice(0, 4).join(' | ').slice(0, 500));
  }
  const glueFile = out.files.find(([name]) => name === 'plugin.js');
  if (!glueFile) throw new TranspileError('transpiler produced no bindings');
  const glue = new TextDecoder().decode(glueFile[1]);
  const hostFunctions = new Set<string>();
  for (const m of glue.matchAll(HOST_DESTRUCTURE_RE)) {
    for (const name of m[1].split(',').map(s => s.trim()).filter(Boolean)) hostFunctions.add(name);
  }
  return {
    glue,
    coreModules: out.files.filter(([name]) => name.endsWith('.wasm')),
    imports: [...out.imports],
    exports: out.exports.map(([n, k]) => [n, k]),
    hostFunctions: [...hostFunctions],
  };
}
