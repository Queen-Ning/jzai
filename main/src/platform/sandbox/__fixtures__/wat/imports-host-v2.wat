;; host ABI 主版本不同（2.0.0）：prepare 必须拒绝
(component
  (type (instance
    (type (func (param "level" u8) (param "message" string)))
    (export "log" (func (type 0)))))
  (import "jianzhi:plugin/host@2.0.0" (instance (type 0))))
