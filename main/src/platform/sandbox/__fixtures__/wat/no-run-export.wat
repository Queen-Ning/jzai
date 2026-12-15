;; 没有导出 run：prepare 必须拒绝（PLUGIN_EXPORT_MISSING）
(component
  (core module $m (func (export "f")))
  (core instance $i (instantiate $m)))
