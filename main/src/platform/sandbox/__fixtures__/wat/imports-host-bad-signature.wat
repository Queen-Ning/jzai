;; host 接口的 call 签名不符（参数为 u32）：prepare 必须拒绝
(component
  (type (instance
    (type (func (param "capability" u32) (result u32)))
    (export "call" (func (type 0)))))
  (import "jianzhi:plugin/host@1.0.0" (instance (type 0))))
