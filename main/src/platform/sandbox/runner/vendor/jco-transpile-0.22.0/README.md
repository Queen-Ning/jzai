# 随主台发行的组件转译器（jco-transpile 0.22.0）

隔离插件运行平台（MC16，企业套件 T-P-23）在 runner 进程中用它把 WebAssembly Component 转成
core 模块与绑定代码，再由 Node 自带的 V8 执行。

| 项 | 内容 |
| --- | --- |
| 来源 | npm `@bytecodealliance/jco-transpile@0.22.0` 的 `vendor/js-component-bindgen-component.*` |
| 许可 | Apache-2.0 WITH LLVM-exception（见同目录 LICENSE） |
| 原始 `js-component-bindgen-component.js` 的 sha256 | `c7c5d0f6e7c06db2486570c4d09e6364a020af383a6219a4d25083c07672cf69` |
| 原始 `.core.wasm` 的 sha256 | `803fd21a4e3afa7925c29cfcc7b7d9252536753a979a702dbe27bbc673bf89e7` |
| 原始 `.core2.wasm` 的 sha256 | `582798f3e640e161fbcb20587c76f33921bded5afaed1eb968abefd75a575ae6` |

## 改动

只有一处：原文件以四条 `import` 从 `@bytecodealliance/preview2-shim/{cli,filesystem,io,random}` 取 WASI 接口，
现改为从同目录的 `wasi-stub.mjs` 导入，文件扩展名改为 `.mjs`。原因：preview2-shim 的 Node 实现会访问真实
文件系统、标准输入输出，并依赖平台相关的原生模块；转译只需要内存中的字节。`wasi-stub.mjs` 提供空环境变量、
没有预打开目录、丢弃的标准输出与随机数。

没有使用原包 `dist/` 中的优化与压缩功能，因此不依赖 binaryen、oxc-minify。

## 校验与升级

`SHA256SUMS` 列出本目录中随主台发行的文件；主台每次拉起 runner 前核对，不一致时不启动 runner。
升级转译器时：取新版本包中的同名文件，重做上述 import 替换，确认 `wasi-stub.mjs` 覆盖了新文件解构的全部名字，
重新生成 `SHA256SUMS`，并更新本文件、`sandbox.types.ts` 的 `TRANSPILER_VERSION` 与 runner 的版本矩阵。
