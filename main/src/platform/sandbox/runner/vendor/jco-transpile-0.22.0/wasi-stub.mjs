/**
 * 转译器组件（js-component-bindgen，WebAssembly）所需 WASI 0.2 接口的最小实现（T-P-23）。
 *
 * 原包从 @bytecodealliance/preview2-shim 导入这些接口；那里的实现会访问真实文件系统与标准输入输出，
 * 并依赖平台相关的原生模块。转译只需要内存中的字节，因此这里只提供：
 * 空环境变量、没有预打开目录、丢弃标准输出（标准错误收集到 lastStderr 便于诊断）、随机数。
 * 文件、目录与终端资源永远不会被创建。
 */

let stderrText = '';
export function takeStderr() {
  const text = stderrText;
  stderrText = '';
  return text;
}

class IoError {
  toDebugString() {
    return 'io error';
  }
}

class InputStream {
  read() {
    throw { tag: 'closed' };
  }
  blockingRead() {
    throw { tag: 'closed' };
  }
}

class OutputStream {
  constructor(sink) {
    this.sink = sink;
  }
  checkWrite() {
    return 1048576n;
  }
  write(contents) {
    this.sink(contents);
  }
  blockingWriteAndFlush(contents) {
    this.sink(contents);
  }
  blockingFlush() {}
}

class Descriptor {
  constructor() {
    throw new Error('filesystem is not available to the transpiler');
  }
}
class DirectoryEntryStream {}
class TerminalInput {}
class TerminalOutput {}

const decoder = new TextDecoder();
const stdoutStream = new OutputStream(() => {});
const stderrStream = new OutputStream(contents => {
  if (stderrText.length < 16384) stderrText += decoder.decode(contents);
});
const stdinStream = new InputStream();

export const environment = {
  getEnvironment: () => [],
  getArguments: () => [],
  initialCwd: () => undefined,
};
export const exit = {
  exit: status => {
    throw new Error(`transpiler exited: ${JSON.stringify(status)}`);
  },
};
export const stderr = { getStderr: () => stderrStream };
export const stdout = { getStdout: () => stdoutStream };
export const stdin = { getStdin: () => stdinStream };
export const terminalInput = { TerminalInput };
export const terminalOutput = { TerminalOutput };
export const terminalStderr = { getTerminalStderr: () => undefined };
export const terminalStdin = { getTerminalStdin: () => undefined };
export const terminalStdout = { getTerminalStdout: () => undefined };
export const preopens = { getDirectories: () => [] };
export const types = {
  Descriptor,
  DirectoryEntryStream,
  filesystemErrorCode: () => undefined,
};
export const error = { Error: IoError };
export const streams = { InputStream, OutputStream };
export const random = {
  getRandomBytes: len => globalThis.crypto.getRandomValues(new Uint8Array(Number(len))),
  getRandomU64: () => globalThis.crypto.getRandomValues(new BigUint64Array(1))[0],
};
