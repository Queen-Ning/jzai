;; 导入 WASI socket（尝试直连网络，如 temporal:7233）：prepare 必须拒绝（T-P-23-C03、C17）
(component
  (type (instance
    (type (func (param "host" string) (param "port" u16) (result u32)))
    (export "connect" (func (type 0)))))
  (import "wasi:sockets/tcp@0.2.0" (instance (type 0))))
