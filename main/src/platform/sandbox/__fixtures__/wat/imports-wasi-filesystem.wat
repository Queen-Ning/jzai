;; 导入 WASI 文件系统：prepare 必须拒绝（T-P-23-C03）
(component
  (type (instance
    (type (func (param "path" string) (result string)))
    (export "read" (func (type 0)))))
  (import "wasi:filesystem/types@0.2.0" (instance (type 0))))
