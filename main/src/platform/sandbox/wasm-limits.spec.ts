import { WASM_PAGE_BYTES, WasmLimitError, capCoreModule } from './wasm-limits';

const HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];

/** 只有一个内存（导出为 memory）的模块；limits 为 memory section 中的原始字节 */
function moduleWithMemory(limits: number[]): Uint8Array {
  const memSection = [0x05, limits.length + 1, 0x01, ...limits];
  const exportSection = [0x07, 0x0a, 0x01, 0x06, ...Buffer.from('memory'), 0x02, 0x00];
  return Uint8Array.from([...HEADER, ...memSection, ...exportSection]);
}

function memoryOf(bytes: Uint8Array): WebAssembly.Memory {
  const instance = new WebAssembly.Instance(new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>), {});
  return instance.exports.memory as WebAssembly.Memory;
}

describe('capCoreModule（MC16 / T-P-23）', () => {
  it('adds a maximum to an unbounded memory so growth stops at the limit', () => {
    const capped = capCoreModule(moduleWithMemory([0x00, 0x01]), { memoryBytes: 4 * WASM_PAGE_BYTES });
    expect(capped.memories).toBe(1);
    const memory = memoryOf(capped.bytes);
    expect(memory.grow(3)).toBe(1);
    expect(() => memory.grow(1)).toThrow(RangeError);
    expect(memory.buffer.byteLength).toBe(4 * WASM_PAGE_BYTES);
  });

  it('keeps a smaller declared maximum and lowers a larger one', () => {
    const small = memoryOf(capCoreModule(moduleWithMemory([0x01, 0x01, 0x02]), { memoryBytes: 8 * WASM_PAGE_BYTES }).bytes);
    expect(() => small.grow(2)).toThrow(RangeError);
    const large = memoryOf(capCoreModule(moduleWithMemory([0x01, 0x01, 0x40]), { memoryBytes: 2 * WASM_PAGE_BYTES }).bytes);
    expect(large.grow(1)).toBe(1);
    expect(() => large.grow(1)).toThrow(RangeError);
  });

  it('rejects an initial memory above the limit and unsupported memory kinds', () => {
    expect(() => capCoreModule(moduleWithMemory([0x00, 0x10]), { memoryBytes: 2 * WASM_PAGE_BYTES }))
      .toThrow(expect.objectContaining({ code: 'PLUGIN_MEMORY_TOO_LARGE' }));
    // 0x03：共享内存（线程）
    expect(() => capCoreModule(moduleWithMemory([0x03, 0x01, 0x02]), { memoryBytes: 4 * WASM_PAGE_BYTES }))
      .toThrow(WasmLimitError);
    // 0x04：memory64
    expect(() => capCoreModule(moduleWithMemory([0x04, 0x01]), { memoryBytes: 4 * WASM_PAGE_BYTES }))
      .toThrow(expect.objectContaining({ code: 'PLUGIN_ARTIFACT_INVALID' }));
  });

  it('caps tables and leaves other sections untouched', () => {
    // table section：1 个 funcref 表，min 1，无上限
    const bytes = Uint8Array.from([...HEADER, 0x04, 0x04, 0x01, 0x70, 0x00, 0x01]);
    const capped = capCoreModule(bytes, { memoryBytes: WASM_PAGE_BYTES, maxTableElements: 10 });
    expect(Array.from(capped.bytes.subarray(8))).toEqual([0x04, 0x05, 0x01, 0x70, 0x01, 0x01, 0x0a]);
    expect(() => new WebAssembly.Module(capped.bytes as Uint8Array<ArrayBuffer>)).not.toThrow();
    expect(() => capCoreModule(Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x0d, 0x00, 0x01, 0x00]), { memoryBytes: WASM_PAGE_BYTES }))
      .toThrow(/not a core WebAssembly module/);
  });
});
