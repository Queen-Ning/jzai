/**
 * T-P-15：首方应用号一次切换为 io.jzai.*（MC10）。
 * 判定函数、保留命名空间、门面、签名检查三条路径、MCP 首方判定、资源目录、旧号退役与预装顺序。
 */
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FIRST_PARTY_APP_ID, RETIRED_FIRST_PARTY_APPS, isFirstPartyAppId, isReservedAppId } from './first-party';
import { AppValidatorService } from './validators/app-validator.service';
import { AppPlatformService } from './services/app-platform.service';
import { PackageSignatureService } from './services/package-signature.service';
import { AppInstallService } from './services/app-install.service';
import { AppUpgradeService } from './services/app-upgrade.service';
import { AppStagingService } from './services/app-staging.service';
import { AppMcpExposeService, isFirstPartyApp } from './services/app-mcp-expose.service';
import { DevMcpService } from './services/dev-mcp.service';
import { BuiltinAppSeedService } from './services/builtin-app-seed.service';

const noIds = () => [new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>(), new Set<string>()] as const;

function pkg(manifest: Record<string, unknown>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-pkg-'));
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
    manifestVersion: '1.0', shortName: 'fp-test', nsPrefix: 'fp', name: { zh: '首方测试' }, version: '1.0.0', ...manifest,
  }));
  fs.writeFileSync(path.join(dir, 'README.md'), 'x'.repeat(220));
  return dir;
}

async function validateCodes(manifest: Record<string, unknown>): Promise<string[]> {
  const dir = pkg(manifest);
  try {
    const report = await new AppValidatorService().validate(dir, ...noIds());
    return report.criticals.map(c => c.code);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('first-party app id (MC10 / T-P-15)', () => {
  // T-P-15-C01
  it('only io.jzai.* is first-party', () => {
    expect(['io.jzai.a', 'com.jianzhi.a', 'com.menhu.a', 'com.acme.a'].map(isFirstPartyAppId)).toEqual([true, false, false, false]);
    expect(isFirstPartyAppId(undefined)).toBe(false);
    expect(FIRST_PARTY_APP_ID.test('io.jzai')).toBe(false);
    expect(isReservedAppId('com.jianzhi.x')).toBe(true);
    expect(isReservedAppId('com.menhu.drawing.dimtuner')).toBe(true);
    expect(isReservedAppId('io.jzai.x')).toBe(false);
    expect(RETIRED_FIRST_PARTY_APPS).toEqual(['com.jianzhi.app-store', 'com.jianzhi.jz-devtools']);
  });

  // T-P-15-C02、C03（升级也走同一校验器）
  it('rejects the reserved namespaces for install and upgrade', async () => {
    expect(await validateCodes({ appId: 'com.jianzhi.x' })).toContain('RESERVED_APP_ID_NAMESPACE');
    expect(await validateCodes({ appId: 'com.menhu.drawing.dimtuner' })).toContain('RESERVED_APP_ID_NAMESPACE');
    expect(await validateCodes({ appId: 'com.acme.x' })).not.toContain('RESERVED_APP_ID_NAMESPACE');
  });

  // T-P-15-C04
  it('rejects appstore:* for non first-party apps and names io.jzai.* in the message', async () => {
    const dir = pkg({ appId: 'com.acme.x', platformCapabilities: ['appstore:manage'] });
    const report = await new AppValidatorService().validate(dir, ...noIds());
    fs.rmSync(dir, { recursive: true, force: true });
    const hit = report.criticals.find(c => c.code === 'DEV_CAP_NOT_FIRST_PARTY');
    expect(hit?.message).toContain('io.jzai.*');
  });

  // T-P-15-C05
  it('accepts io.jzai.* with appstore:manage and builds the manage facade', async () => {
    expect(await validateCodes({ appId: 'io.jzai.x', platformCapabilities: ['appstore:manage'] })).toEqual([]);
    const platform = new AppPlatformService({} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any, {} as any);
    const facade = platform.buildFacade({ appId: 'io.jzai.x', platformCapabilities: ['appstore:manage'] } as any);
    expect(typeof facade?.stageAndInstall).toBe('function');
    expect(platform.buildFacade({ appId: 'com.jianzhi.x', platformCapabilities: ['appstore:manage'] } as any)).toBeUndefined();
  });

  // T-P-15-C06
  describe('unsigned io.jzai.* package is refused on install, upgrade and staging', () => {
    let dir: string;
    const enforce = process.env.APP_SIGNATURE_ENFORCE;
    beforeEach(() => {
      delete process.env.APP_SIGNATURE_ENFORCE;
      dir = pkg({ appId: 'io.jzai.unsigned' });
    });
    afterEach(() => {
      if (enforce === undefined) delete process.env.APP_SIGNATURE_ENFORCE; else process.env.APP_SIGNATURE_ENFORCE = enforce;
      fs.rmSync(dir, { recursive: true, force: true });
    });
    const registry = {
      getExistingIds: async () => ({ appIds: new Set(), shortNames: new Set(), nsPrefixes: new Set(), schemaNames: new Set(), panelIds: new Set(), toolIds: new Set() }),
      findOne: async () => ({ appId: 'io.jzai.unsigned', manifest: { shortName: 'fp-test', nsPrefix: 'fp' } }),
    };

    it('install', async () => {
      const service = new AppInstallService(
        {} as any, {} as any, new AppValidatorService(), registry as any, {} as any, {} as any, {} as any, {} as any,
        {} as any, {} as any, new PackageSignatureService(), {} as any,
      );
      await expect(service.installFromStage(dir)).rejects.toThrow('官方应用包缺少签名');
    });

    it('upgrade', async () => {
      const service = new AppUpgradeService(
        {} as any, {} as any, new AppValidatorService(), registry as any, {} as any, {} as any, {} as any,
        new PackageSignatureService(), {} as any,
      );
      const signatures = (service as any).signatures as PackageSignatureService;
      jest.spyOn(signatures, 'hashFile').mockResolvedValue('sha');
      (service as any).extractToTemp = async () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-up-')); fs.cpSync(dir, d, { recursive: true }); return d; };
      await expect(service.upgrade('io.jzai.unsigned', '/nowhere.jzapp')).rejects.toThrow('官方应用包缺少签名');
    });

    it('staging', async () => {
      const failures: string[] = [];
      const operations = {
        create: () => ({ stageId: 's1' }), get: () => ({ stageId: 's1' }), setStageDir: () => undefined,
        update: () => undefined, fail: (_id: string, msg: string) => failures.push(String(msg)), clearStageDir: () => undefined,
        stageReady: () => undefined, markStaged: () => undefined,
      };
      const signatures = new PackageSignatureService();
      jest.spyOn(signatures, 'hashFile').mockResolvedValue('sha');
      const service = new AppStagingService(
        new AppValidatorService(), registry as any, operations as any,
        { extract: async (_p: string, dest: string) => fs.cpSync(dir, dest, { recursive: true }) } as any,
        signatures,
      );
      await (service as any).stage('/nowhere.jzapp', 's1');
      expect(failures).toContain('官方应用包缺少签名，拒绝安装');
    });
  });

  // T-P-15-C07
  it('treats an installed old-id package with appstore:manage as third-party for MCP and resources', async () => {
    const old = { appId: 'com.jianzhi.jz-devtools', status: 'active', installDir: '/x/old', manifest: { appId: 'com.jianzhi.jz-devtools', platformCapabilities: ['appstore:manage'], backend: { toolProviders: [{ toolIds: ['jd_x'], mcpExposed: true }] } } };
    const fresh = { appId: 'io.jzai.jz-devtools', status: 'active', installDir: '/x/new', manifest: { appId: 'io.jzai.jz-devtools', platformCapabilities: ['appstore:manage'] } };
    expect(isFirstPartyApp(old.manifest)).toBe(false);
    expect(isFirstPartyApp(fresh.manifest)).toBe(true);
    const registry = { findOne: async (id: string) => [old, fresh].find(a => a.appId === id), findAll: async () => [old, fresh] };
    const db = { query: async () => ({ rows: [] }) };
    const expose = new AppMcpExposeService(db as any, registry as any);
    await expect(expose.isAllowed('com.jianzhi.jz-devtools')).resolves.toBe(false);
    await expect(expose.isAllowed('io.jzai.jz-devtools')).resolves.toBe(true);
    const devMcp = new DevMcpService({} as any, {} as any, registry as any, {} as any, {} as any, {} as any, {} as any);
    await expect((devMcp as any).resourceRoots()).resolves.toEqual(['/x/new']);
  });

  describe('legacy first-party retirement', () => {
    function seedService(records: Record<string, { status: string }>, opts: { failFirst?: boolean } = {}) {
      const deleted: string[] = [];
      const audits: string[] = [];
      const sql: Array<[string, unknown[]]> = [];
      const registry = {
        findOne: async (id: string) => (records[id] ? { appId: id, ...records[id] } : null),
      };
      let calls = 0;
      const uninstaller = {
        uninstall: jest.fn(async (id: string, o: { purgeData?: boolean }) => {
          calls++;
          if (opts.failFirst && calls === 1) throw new Error('disk busy');
          expect(o).toEqual({ purgeData: true });
          deleted.push(id);
          delete records[id];
        }),
      };
      const db = { query: jest.fn(async (q: string, p: unknown[]) => { sql.push([q, p]); return { rows: [] }; }) };
      const audit = { log: jest.fn(async (id: string, action: string) => { audits.push(`${id}:${action}`); }) };
      const install = { install: jest.fn(async () => undefined) };
      const service = new BuiltinAppSeedService(
        registry as any, install as any, {} as any, {} as any, uninstaller as any, db as any, audit as any,
      );
      return { service, deleted, audits, sql, uninstaller, install };
    }

    // T-P-15-C08
    it('retires both old ids in any status and removes residual grants, meta and MCP approvals', async () => {
      const s = seedService({ 'com.jianzhi.app-store': { status: 'active' }, 'com.jianzhi.jz-devtools': { status: 'uninstalled' } });
      await s.service.retireLegacyApps();
      expect(s.deleted).toEqual(['com.jianzhi.app-store', 'com.jianzhi.jz-devtools']);
      expect(s.audits).toEqual(['com.jianzhi.app-store:retire_legacy_first_party', 'com.jianzhi.jz-devtools:retire_legacy_first_party']);
      const tables = s.sql.map(([q]) => q.match(/FROM (\w+)/)![1]);
      expect(tables).toEqual(['jz_resource_grants', 'jz_resource_meta', 'jz_app_mcp_expose', 'jz_resource_grants', 'jz_resource_meta', 'jz_app_mcp_expose']);
      expect(s.sql[0][0]).toContain("resource_type = 'app'");
      // 面板级授权按面板 id 保存，改号后沿用，退役不删（发版说明第 3 点）
      expect(s.sql.every(([q]) => !/resource_type = 'panel'/.test(q))).toBe(true);
    });

    // T-P-15-C09
    it('does not touch other old-id apps such as the drawing tuner', async () => {
      const s = seedService({ 'com.menhu.drawing.dimtuner': { status: 'active' } });
      await s.service.retireLegacyApps();
      expect(s.uninstaller.uninstall).not.toHaveBeenCalled();
    });

    // T-P-15-C10
    it('logs a failure and continues with the next app', async () => {
      const s = seedService({ 'com.jianzhi.app-store': { status: 'active' }, 'com.jianzhi.jz-devtools': { status: 'active' } }, { failFirst: true });
      await expect(s.service.retireLegacyApps()).resolves.toBeUndefined();
      expect(s.deleted).toEqual(['com.jianzhi.jz-devtools']);
    });

    // T-P-15-C16
    it('retires a record left in failed status by an earlier attempt', async () => {
      const s = seedService({ 'com.jianzhi.jz-devtools': { status: 'failed' } });
      await s.service.retireLegacyApps();
      expect(s.deleted).toEqual(['com.jianzhi.jz-devtools']);
    });

    // T-P-15-C11、C12、C15
    it('retires before preinstalling, and still retires when the bundled dir is missing', async () => {
      const prev = process.env.BUNDLED_APPS_DIR;
      const bundled = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-bundled-'));
      try {
        // C11：先退役后预装
        const order: string[] = [];
        const s = seedService({ 'com.jianzhi.app-store': { status: 'active' } });
        s.uninstaller.uninstall.mockImplementation(async (id: string) => { order.push(`retire:${id}`); });
        s.install.install.mockImplementation(async () => { order.push('install'); });
        fs.writeFileSync(path.join(bundled, 'io.jzai.app-store-2.0.0.jzapp'), 'x');
        (s.service as any).peekManifest = async () => ({ appId: 'io.jzai.app-store', version: '2.0.0' });
        process.env.BUNDLED_APPS_DIR = bundled;
        await s.service.seed();
        expect(order).toEqual(['retire:com.jianzhi.app-store', 'install']);

        // C12：全新实例，无旧号记录，正常预装
        const fresh = seedService({});
        (fresh.service as any).peekManifest = async () => ({ appId: 'io.jzai.app-store', version: '2.0.0' });
        await fresh.service.seed();
        expect(fresh.uninstaller.uninstall).not.toHaveBeenCalled();
        expect(fresh.install.install).toHaveBeenCalledTimes(1);

        // C15：预装目录不存在仍执行退役
        process.env.BUNDLED_APPS_DIR = path.join(bundled, 'missing');
        const noDir = seedService({ 'com.jianzhi.app-store': { status: 'active' } });
        await noDir.service.seed();
        expect(noDir.deleted).toEqual(['com.jianzhi.app-store']);
        expect(noDir.install.install).not.toHaveBeenCalled();
      } finally {
        if (prev === undefined) delete process.env.BUNDLED_APPS_DIR; else process.env.BUNDLED_APPS_DIR = prev;
        fs.rmSync(bundled, { recursive: true, force: true });
      }
    });
  });
});
