;; 导入 WASI 环境变量（探测宿主环境）：prepare 必须拒绝（T-P-23-C03）
(component
  (type (instance
    (type (list (tuple string string)))
    (type (func (result 0)))
    (export "get-environment" (func (type 1)))))
  (import "wasi:cli/environment@0.2.0" (instance (type 0))))
