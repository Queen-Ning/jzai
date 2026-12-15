/**
 * T-P-08（MC07）：055 迁移静态验证（写法参照 048-migration.spec.ts）。在真实库上的执行与重复执行见 inbox.pg.spec.ts。
 */
import * as fs from 'fs';
import * as path from 'path';

const SQL = fs.readFileSync(path.join(__dirname, '../../db/migrations/055_inbox.sql'), 'utf-8');

describe('迁移 055_inbox（MC07 / T-P-08）', () => {
  // T-P-08-C01（静态部分）
  it('C01: both tables and indexes are created idempotently', () => {
    expect(SQL).toContain('CREATE TABLE IF NOT EXISTS jz_inbox_messages');
    expect(SQL).toContain('CREATE TABLE IF NOT EXISTS jz_inbox_tasks');
    expect(SQL).toContain('CREATE INDEX IF NOT EXISTS idx_inbox_messages_user');
    expect(SQL).toContain('CREATE INDEX IF NOT EXISTS idx_inbox_tasks_assignee');
    expect(SQL).not.toMatch(/CREATE (TABLE|INDEX) (?!IF NOT EXISTS)/);
  });

  it('declares the unique keys used for idempotent writes', () => {
    expect(SQL).toContain('CONSTRAINT uq_inbox_messages_dedup UNIQUE (app_id, user_id, dedup_key)');
    expect(SQL).toContain('CONSTRAINT uq_inbox_tasks_ref UNIQUE (app_id, task_ref)');
  });

  it('restricts enumerations to the §8.10 contract and cascades user deletion', () => {
    expect(SQL).toContain("CHECK (category IN ('task_assigned','approval_result','alert','project_event','system'))");
    expect(SQL).toContain("CHECK (kind IN ('approval','input','review','exception','work_item'))");
    expect(SQL).toContain("CHECK (status IN ('pending','in_progress','waiting','completed','cancelled','expired'))");
    expect(SQL.match(/CHECK \(priority IN \('urgent','normal','low'\)\)/g)).toHaveLength(2);
    expect(SQL.match(/REFERENCES jz_users\(id\) ON DELETE CASCADE/g)).toHaveLength(2);
    expect(SQL).toContain('version         BIGINT NOT NULL');
  });
});
