-- 056：权限字典收敛（角色体系重构）——从所有角色的 permissions 数组中剔除已失效/未知权限项。
-- 死项（全仓无判定点）：chat:coworker, kb:review, cfg:model, cfg:automation
-- 另剔除任何不在现行字典内的历史残留项；幂等（数组重排无关，重复执行结果相同）。
UPDATE jz_roles
SET permissions = COALESCE((
  SELECT array_agg(p)
  FROM unnest(permissions) AS p
  WHERE p = ANY(ARRAY[
    'chat:use',
    'kb:read','kb:write',
    'cw:view','cw:manage','cw:build',
    'dash:view','dash:view_all',
    'cfg:users',
    'nav:skills','nav:connectors','nav:agents','nav:apps','nav:dashboard','nav:settings',
    'sys:admin'
  ]::text[])
), '{}');
