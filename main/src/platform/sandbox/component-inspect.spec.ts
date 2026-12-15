import * as fs from 'fs';
import * as path from 'path';
import { checkComponent, inspectComponent } from './component-inspect';

const FIX = path.join(__dirname, '__fixtures__');
const read = (name: string) => new Uint8Array(fs.readFileSync(path.join(FIX, name)));

describe('component-inspect（MC16 / T-P-23）', () => {
  it('reads the host import, its members and the run export of a real component', () => {
    const info = inspectComponent(read('bridged.wasm'));
    expect(info.imports).toEqual([{ name: 'jianzhi:plugin/host@1.0.0', kind: 'instance', members: ['call', 'http', 'log'] }]);
    expect(info.hostInstances.get('jianzhi:plugin/host@1.0.0')).toBeNull();
    expect(info.exports).toContainEqual({ name: 'run', sort: 'func' });
    expect(inspectComponent(read('pure.wasm')).imports).toEqual([]);
  });

  it('accepts the bridged fixture in bridged mode and the pure fixture in both modes', () => {
    expect(checkComponent(read('bridged.wasm'), 'bridged')).toBeNull();
    expect(checkComponent(read('pure.wasm'), 'pure')).toBeNull();
    expect(checkComponent(read('pure.wasm'), 'bridged')).toBeNull();
  });

  it('rejects any import in pure mode (in-transaction plugins get no bridge)', () => {
    expect(checkComponent(read('bridged.wasm'), 'pure')).toEqual(expect.objectContaining({
      code: 'PLUGIN_IMPORT_NOT_ALLOWED', imports: ['jianzhi:plugin/host@1.0.0'],
    }));
  });

  // T-P-23-C03（主台进程中的检查，runner 不参与）
  it.each([
    ['imports-wasi-filesystem.wasm', 'wasi:filesystem/types@0.2.0'],
    ['imports-wasi-environment.wasm', 'wasi:cli/environment@0.2.0'],
    ['imports-wasi-sockets.wasm', 'wasi:sockets/tcp@0.2.0'],
    ['imports-host-v2.wasm', 'jianzhi:plugin/host@2.0.0'],
  ])('C03: %s is rejected and the import is named', (file, imported) => {
    const problem = checkComponent(read(file), 'bridged');
    expect(problem).toEqual(expect.objectContaining({ code: 'PLUGIN_IMPORT_NOT_ALLOWED', imports: [imported] }));
    expect(problem!.message).toContain(imported);
  });

  it('C03: unknown host functions and different signatures are rejected', () => {
    const unknown = checkComponent(read('imports-unknown-host-fn.wasm'), 'bridged');
    expect(unknown).toEqual(expect.objectContaining({ code: 'PLUGIN_IMPORT_NOT_ALLOWED', imports: ['jianzhi:plugin/host@1.0.0'] }));
    expect(unknown!.message).toContain('unknown host function exec');
    const signature = checkComponent(read('imports-host-bad-signature.wasm'), 'bridged');
    expect(signature!.message).toContain('host function call has a different signature');
  });

  it('rejects core modules, components without run and garbage', () => {
    expect(checkComponent(read('core-module.wasm'), 'pure')!.code).toBe('PLUGIN_NOT_COMPONENT');
    expect(checkComponent(read('no-run-export.wasm'), 'pure')!.code).toBe('PLUGIN_EXPORT_MISSING');
    expect(checkComponent(new Uint8Array([1, 2, 3]), 'pure')!.code).toBe('PLUGIN_NOT_COMPONENT');
    const truncated = read('bridged.wasm').subarray(0, 60);
    expect(checkComponent(truncated, 'bridged')!.code).toBe('PLUGIN_ARTIFACT_INVALID');
  });
});
