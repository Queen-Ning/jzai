-- MC07（企业套件 T-P-08）：消息与待办中心。应用（声明 inbox:publish）经 ctx.inbox 写入投影；
-- 任务与消息的权威在应用内，这里只存副本（第二层设计 §8.10）。用户删除时随之删除。

CREATE TABLE IF NOT EXISTS jz_inbox_messages (
  id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id      TEXT NOT NULL,
  user_id     TEXT NOT NULL REFERENCES jz_users(id) ON DELETE CASCADE,
  category    TEXT NOT NULL CHECK (category IN ('task_assigned','approval_result','alert','project_event','system')),
  priority    TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','normal','low')),
  title       TEXT NOT NULL,
  summary     TEXT,
  subject     JSONB,
  deep_link   JSONB,
  dedup_key   TEXT,
  expires_at  TIMESTAMPTZ,
  read_at     TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- 同一应用、同一接收人、同一去重键只保留一条；去重键为空时不去重
  CONSTRAINT uq_inbox_messages_dedup UNIQUE (app_id, user_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_inbox_messages_user ON jz_inbox_messages (user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_inbox_messages_app ON jz_inbox_messages (app_id);

CREATE TABLE IF NOT EXISTS jz_inbox_tasks (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  app_id          TEXT NOT NULL,
  task_ref        TEXT NOT NULL,
  version         BIGINT NOT NULL,
  assignee_id     TEXT NOT NULL REFERENCES jz_users(id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('approval','input','review','exception','work_item')),
  status          TEXT NOT NULL CHECK (status IN ('pending','in_progress','waiting','completed','cancelled','expired')),
  priority        TEXT NOT NULL DEFAULT 'normal' CHECK (priority IN ('urgent','normal','low')),
  title           TEXT NOT NULL,
  due_at          TIMESTAMPTZ,
  subject         JSONB,
  summary_fields  JSONB NOT NULL DEFAULT '[]'::jsonb,
  deep_link       JSONB,
  quick_actions   JSONB NOT NULL DEFAULT '[]'::jsonb,
  last_error      TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  completed_at    TIMESTAMPTZ,
  -- 以 (app_id, task_ref) 定位一条任务；version 只增不减（旧版本不覆盖新版本）
  CONSTRAINT uq_inbox_tasks_ref UNIQUE (app_id, task_ref)
);
CREATE INDEX IF NOT EXISTS idx_inbox_tasks_assignee ON jz_inbox_tasks (assignee_id, status, updated_at DESC);
