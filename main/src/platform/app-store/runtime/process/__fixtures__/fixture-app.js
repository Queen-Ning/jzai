'use strict';
/**
 * 独立进程运行时测试夹具：同一份代码分别以同进程（DynamicModuleLoader）与独立进程（子进程入口）
 * 加载，用于契约比对（T-P-13）。只用 Node 内置能力，不依赖任何包。
 */
const text = t => ({ content: [{ type: 'text', text: t }] });
const params = { type: 'object', properties: { text: { type: 'string' } } };

class FixtureTools {
  constructor(ctx) {
    this.ctx = ctx;
    this.toolIds = [
      'fx_echo', 'fx_json', 'fx_fail', 'fx_fail_code', 'fx_fail_status', 'fx_ctx', 'fx_env',
      'fx_update', 'fx_slow', 'fx_llm', 'fx_platform_tool', 'fx_conn',
    ];
    this.tokenLimits = { fx_echo: 1234 };
  }

  getCatalog() {
    return this.toolIds.map(id => ({ id, label: id, group: 'fixture' }));
  }

  async createTools(tctx) {
    const ctx = this.ctx;
    return [
      { name: 'fx_echo', label: 'Echo', description: 'echo text', parameters: params,
        execute: async (_id, args) => text(String(args.text)) },
      { name: 'fx_json', description: 'json details', parameters: params,
        execute: async (_id, args) => ({ content: [{ type: 'text', text: 'j' }], details: { n: 1, list: [1, 2], nested: { at: '2026' }, args } }) },
      { name: 'fx_fail', description: 'throws', parameters: params,
        execute: async () => { throw new Error('tool exploded'); } },
      { name: 'fx_fail_code', description: 'throws with pg code', parameters: params,
        execute: async () => { const e = new Error('duplicate key value'); e.code = '23505'; throw e; } },
      { name: 'fx_fail_status', description: 'throws axios-like', parameters: params,
        execute: async () => { const e = new Error('upstream refused'); e.response = { status: 403, headers: {} }; throw e; } },
      { name: 'fx_ctx', description: 'context', parameters: params, confirm: true,
        execute: async () => text(JSON.stringify({
          userId: tctx.userId,
          principalType: tctx.principal && tctx.principal.type,
          appId: tctx.appId,
          hasPiAi: tctx.piAi !== undefined,
          hasConnections: !!tctx.connections,
        })) },
      { name: 'fx_env', description: 'env keys', parameters: params,
        execute: async () => text(JSON.stringify(Object.keys(process.env).sort())) },
      { name: 'fx_update', description: 'progress', parameters: params,
        execute: async (_id, _args, _signal, onUpdate) => {
          if (typeof onUpdate === 'function') { onUpdate({ step: 1 }); onUpdate({ step: 2 }); }
          return text('done');
        } },
      { name: 'fx_slow', description: 'slow, abortable', parameters: params,
        execute: (_id, _args, signal) => new Promise(resolve => {
          const timer = setTimeout(() => resolve(text('slow-done')), 5000);
          if (signal) signal.addEventListener('abort', () => {
            clearTimeout(timer);
            ctx.logger.log('fx_slow aborted');
            resolve(text('aborted'));
          });
        }) },
      { name: 'fx_llm', description: 'llm', parameters: params,
        execute: async (_id, args) => text((await ctx.llm.call({ prompt: args.text })).text) },
      { name: 'fx_platform_tool', description: 'platform tool', parameters: params,
        execute: async (_id, args) => ({ content: [{ type: 'text', text: 'ok' }], details: await ctx.tools.call(args.text, { a: 1 }) }) },
      { name: 'fx_conn', description: 'tool ctx connections', parameters: params,
        execute: async () => ({ content: [{ type: 'text', text: 'c' }], details: await tctx.connections.listBindings() }) },
    ];
  }
}

class Fx {
  constructor(ctx) { this.ctx = ctx; }
  async echo(body, inv) { return { body, userId: inv.userId, permissions: inv.permissions, appId: inv.appId }; }
  async dates() { return { at: new Date('2026-01-01T00:00:00Z'), list: [new Date(0)] }; }
  async withToJson() { return { money: { toJSON() { return '12.30'; } }, n: 1 }; }
  async nothing() { return undefined; }
  async nul() { return null; }
  async text() { return 'plain text'; }
  async num() { return 42; }
  async bool() { return false; }
  async array() { return [1, 'a', { b: true }]; }
  async buffer() { return { data: Buffer.from('ab') }; }
  async fail() { throw new Error('controller exploded'); }
  async failCode() { const e = new Error('dup'); e.code = '23505'; throw e; }
  async failUpperCode() { const e = new Error('readonly period'); e.code = 'LICENSE_READONLY'; throw e; }
  async failStatusPlain() { const e = new Error('looks like 400'); e.status = 400; throw e; }
  async callTool(body, inv) { return inv.tools.call(body.name, body.params); }
  async callToolCatch(body, inv) {
    try { await inv.tools.call(body.name, {}); return 'no error'; }
    catch (e) { return { name: e.name, message: e.message, status: e.status }; }
  }
  async conn(_body, inv) { return inv.connections.listBindings(); }
  async platform() { return this.ctx.platform ? this.ctx.platform.listPlatformTools() : 'none'; }
  async platformNested() { return this.ctx.platform ? this.ctx.platform.market.websiteUrl() : 'none'; }
  async config() { return this.ctx.config; }
  async workspace() {
    await this.ctx.workspace.writeFile('a/b.txt', Buffer.from('hi'));
    return (await this.ctx.workspace.readFile('a/b.txt')).toString();
  }
  async escape() { return this.ctx.workspace.readFile('../../etc/passwd'); }
  async noPlatformTool() { return this.ctx.tools.call('shell', {}); }
  async appConnections() { return this.ctx.connections.listBindings(); }
  async noPool() { return this.ctx.query('select 1'); }
  async log() { this.ctx.logger.warn('fixture warn'); return 'logged'; }
  async queryShape() {
    const r = await this.ctx.query('select 1::int as a, $1::text as b', ['x']);
    return { rows: r.rows, rowCount: r.rowCount, command: r.command, fields: r.fields.map(f => [f.name, f.dataTypeID]) };
  }
  async txFail(body) {
    await this.ctx.transaction(async c => {
      await c.query(`insert into ${body.table}(v) values (1)`);
      await c.query(`insert into ${body.table}(v) values (2)`);
      throw new Error('tx boom');
    });
  }
  async count(body) {
    const r = await this.ctx.query(`select count(*)::int as n from ${body.table}`);
    return r.rows[0].n;
  }
  async crashLater() { setTimeout(() => { throw new Error('async crash'); }, 10); return 'scheduled'; }
  async hang() { return new Promise(() => undefined); }
  /** 同步占用事件循环 body.ms 毫秒（心跳测试） */
  block(body) { const end = Date.now() + Number(body.ms || 0); while (Date.now() < end) { /* busy */ } return 'unblocked'; }
  async pid() { return process.pid; }
  /** MC11：授权状态（ctx 与本次调用） */
  async license(_body, inv) { return { ctx: this.ctx.license.getState(), invocation: inv.license }; }
}

class FixtureModule {
  static forApp(ctx) {
    // 监管测试：标记文件存在时，在 forApp 中直接退出（模拟重启后立即崩溃）
    if (ctx.config.crashMarker && require('fs').existsSync(ctx.config.crashMarker)) process.exit(3);
    let activated = 0;
    return {
      toolProviders: [new FixtureTools(ctx)],
      controllers: { Fx: new Fx(ctx) },
      onActivate() { activated += 1; ctx.logger.log(`activated ${activated}`); },
      async onDeactivate(reason) {
        const delay = Number(ctx.config.deactivateDelayMs || 0);
        if (delay > 0) await new Promise(r => setTimeout(r, delay));
        ctx.logger.log(`deactivated ${reason}`);
      },
      onLicenseChange(state) { ctx.logger.log(`license ${JSON.stringify(state)}`); },
    };
  }
}

exports.FixtureModule = FixtureModule;
