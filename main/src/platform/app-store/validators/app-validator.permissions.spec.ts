/**
 * T-P-20（MC12）：permissions[].group 只能取固定的五个值；权限项超过 300 警告、超过 500 拒绝（30 §3.10）。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { AppValidatorService } from './app-validator.service';
import { AppManifestSchema } from './manifest.schema';

function manifest(permissions: unknown[]) {
  return {
    manifestVersion: '1.0',
    appId: 'com.acme.perm',
    shortName: 'perm-test',
    nsPrefix: 'pt',
    name: { zh: '权限测试包' },
    version: '1.0.0',
    permissions,
  };
}

async function validate(m: unknown) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jzapp-perm-'));
  try {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(m));
    fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
    const report = await new AppValidatorService().validate(dir, new Set(), new Set(), new Set(), new Set(), new Set(), new Set());
    return {
      criticals: report.criticals.map(r => r.code),
      warnings: report.all.filter(r => r.level === 'warning').map(r => r.code),
      messages: report.criticals.map(r => r.message),
    };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const perms = (n: number) => Array.from({ length: n }, (_, i) => ({ id: `pt:p${i}`, label: { zh: `权限 ${i}` }, group: 'function' }));

describe('manifest permissions group and count（MC12 / T-P-20）', () => {
  // T-P-20-C01
  it('C01: group "role" is critical PERM_GROUP_INVALID and the message lists the allowed values', async () => {
    const r = await validate(manifest([{ id: 'pt:use', label: { zh: '进入' }, group: 'role' }]));
    expect(r.criticals).toEqual(['PERM_GROUP_INVALID']);
    expect(r.messages[0]).toContain('function, operation, scope, field, other');
  });

  it('accepts every allowed group, a missing group and a description', async () => {
    const r = await validate(manifest([
      ...['function', 'operation', 'scope', 'field', 'other'].map(g => ({ id: `pt:${g}`, label: { zh: g }, group: g })),
      { id: 'pt:none', label: { zh: '不分组' }, description: { zh: '说明', en: 'desc' } },
    ]));
    expect(r.criticals).toEqual([]);
  });

  it('keeps group and description when the manifest is parsed for install (zod does not strip them)', () => {
    const parsed = AppManifestSchema.parse(manifest([{ id: 'pt:use', label: { zh: '进入' }, group: 'operation', description: { zh: '说明' } }]));
    expect(parsed.permissions?.[0]).toEqual({ id: 'pt:use', label: { zh: '进入' }, group: 'operation', description: { zh: '说明' } });
  });

  it('warns above 300 permissions and rejects above 500', async () => {
    expect((await validate(manifest(perms(300)))).warnings).not.toContain('PERM_MANY');
    const many = await validate(manifest(perms(301)));
    expect(many.criticals).toEqual([]);
    expect(many.warnings).toContain('PERM_MANY');
    expect((await validate(manifest(perms(500)))).criticals).toEqual([]);
    const tooMany = await validate(manifest(perms(501)));
    expect(tooMany.criticals).toEqual(['PERM_TOO_MANY']);
    expect(tooMany.warnings).not.toContain('PERM_MANY');
  });
});
