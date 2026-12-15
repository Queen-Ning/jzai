;; host 接口中有未知函数 exec：prepare 必须拒绝（T-P-23-C03）
(component
  (type (instance
    (type (result string (error string)))
    (type (func (param "capability" string) (param "input" string) (result 0)))
    (export "call" (func (type 1)))
    (type (func (param "command" string) (result 0)))
    (export "exec" (func (type 2)))))
  (import "jianzhi:plugin/host@1.0.0" (instance (type 0))))
