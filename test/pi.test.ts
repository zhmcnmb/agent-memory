import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { readAutoConsolidateState } from '../src/core/auto_consolidate.js';
import { remember } from '../src/core/records.js';
import piExtension from '../adapters/pi/index.js';

function makeMockPi() {
  const handlers = new Map<string, ((...a: any[]) => Promise<any>)[]>();
  const tools = new Map<string, any>();
  return {
    handlers,
    tools,
    api: {
      on(event: string, fn: (...a: any[]) => Promise<any>) {
        handlers.set(event, [...(handlers.get(event) ?? []), fn]);
      },
      registerTool(def: any) {
        tools.set(def.name, def);
      },
    },
    async emit(event: string, payload?: any) {
      let res;
      for (const fn of handlers.get(event) ?? []) res = await fn(payload);
      return res;
    },
  };
}

describe('Pi adapter', () => {
  it('registers 8 tools, snapshots brief once, injects into system prompt, and defaults search project', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-pi-'));
    const vault = path.join(root, 'vault');
    const cache = path.join(root, 'cache');
    const work = path.join(root, 'work-p');
    mkdirSync(vault);
    mkdirSync(work);
    const cfg = { vault, cache, host: 'host-a', agent: 'pi', file: null };
    await remember(cfg, { kind: 'project', title: 'DemoPi', body: 'Pi 适配器测试项目。', extra: { paths: { 'host-a': work } }, byHuman: true });
    await remember(cfg, { kind: 'preference', title: '保持简洁', body: '输出短句。' });
    const lDemo = await remember(cfg, { kind: 'lesson', title: '构建参数校验', body: 'DemoPi 必须校验参数。', projects: ['DemoPi'] });
    await remember(cfg, { kind: 'lesson', title: '构建参数校验清单', body: '其他项目的参数校验。', projects: ['OtherProj'], force: true });

    const prevCwd = process.cwd();
    const prevEnv = { ...process.env };
    try {
      process.chdir(work);
      process.env.AMEM_VAULT = vault;
      process.env.AMEM_CACHE = cache;
      process.env.AMEM_HOST = 'host-a';
      process.env.AMEM_CONFIG = path.join(root, 'none.json');
      delete process.env.AMEM_INDEPENDENT;

      const pi = makeMockPi();
      piExtension(pi.api);
      expect([...pi.tools.keys()]).toHaveLength(8);
      expect(pi.tools.has('amem_brief')).toBe(false);

      await pi.emit('session_start');
      const injected = await pi.emit('before_agent_start', { systemPrompt: 'BASE' });
      expect(injected.systemPrompt).toContain('BASE');
      expect(injected.systemPrompt).toContain('[amem] 项目 DemoPi');
      expect(injected.systemPrompt).toContain('Pi 适配器测试项目。');

      // amem_search without explicit project boosts DemoPi via sessionProjectId
      const res = await pi.tools.get('amem_search').execute('1', { query: '构建参数校验' });
      const hits = JSON.parse(res.content[0].text);
      expect(hits[0].id).toBe(lDemo.meta.id);
    } finally {
      process.chdir(prevCwd);
      for (const k of ['AMEM_VAULT', 'AMEM_CACHE', 'AMEM_HOST', 'AMEM_CONFIG', 'AMEM_INDEPENDENT']) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
  });

  it('asks the user to pick a side when rules conflict', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-pi-'));
    const vault = path.join(root, 'vault'), target = path.join(root, 'AGENTS.md');
    mkdirSync(path.join(vault, 'rules'), { recursive: true });
    writeFileSync(path.join(vault, 'rules', 'r.md'), `---\ntargets: { host-a: '${target.replaceAll('\\', '/')}' }\n---\n甲\n`);
    writeFileSync(target, '乙\n');
    try {
      vi.stubEnv('AMEM_CONFIG', path.join(root, 'none.json'));
      vi.stubEnv('AMEM_CACHE', path.join(root, 'cache'));
      vi.stubEnv('AMEM_VAULT', vault);
      vi.stubEnv('AMEM_HOST', 'host-a');
      const pi = makeMockPi();
      piExtension(pi.api);
      await pi.emit('session_start');
      const { systemPrompt } = await pi.emit('before_agent_start', { systemPrompt: 'BASE' });
      expect(systemPrompt).toContain('由用户选保留哪边');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('runs due maintenance through the detached CLI only for a normal Pi session', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-pi-'));
    const cfg = { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent: 'pi', file: null };
    mkdirSync(cfg.vault);
    const old = await remember(cfg, { kind: 'lesson', title: 'expired', body: 'archive me', valid_until: '2001-01-01' });
    const config = path.join(root, 'config.json');
    writeFileSync(config, JSON.stringify({ ...cfg, consolidate: { provider: 'command', command: [process.execPath, '-e', 'process.exit(1)'], gitSnapshot: false } }), 'utf8');
    try {
      vi.stubEnv('AMEM_CONFIG', config);
      vi.stubEnv('AMEM_CACHE', cfg.cache);
      vi.stubEnv('AMEM_VAULT', cfg.vault);
      vi.stubEnv('AMEM_SKIP_AUTO_CONSOLIDATE', '0');
      vi.stubEnv('AMEM_CONSOLIDATE_AUTO', 'true');
      for (const independent of ['1', '0']) {
        vi.stubEnv('AMEM_INDEPENDENT', independent);
        const pi = makeMockPi();
        piExtension(pi.api);
        await pi.emit('session_start');
        if (independent === '1') expect(readAutoConsolidateState(cfg.cache)).toBeNull();
      }
      await vi.waitFor(() => expect(readAutoConsolidateState(cfg.cache)?.status).toBe('maintained_only'), { timeout: 4000 });
      expect(existsSync(path.join(cfg.vault, '_archive', old.path))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('narrows to 2 background tools and independent brief when AMEM_INDEPENDENT=1', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-pi-ind-'));
    const vault = path.join(root, 'vault');
    const cache = path.join(root, 'cache');
    mkdirSync(vault);
    const cfg = { vault, cache, host: 'host-a', agent: 'pi', file: null };
    await remember(cfg, { kind: 'journal', title: '隐藏日志', body: '- 做了：不应可见', projects: ['P'] });

    const prevEnv = { ...process.env };
    try {
      process.env.AMEM_VAULT = vault;
      process.env.AMEM_CACHE = cache;
      process.env.AMEM_HOST = 'host-a';
      process.env.AMEM_CONFIG = path.join(root, 'none.json');
      process.env.AMEM_INDEPENDENT = '1';

      const pi = makeMockPi();
      piExtension(pi.api);
      expect([...pi.tools.keys()]).toEqual(['amem_search', 'amem_get']);
      await pi.emit('session_start');
      const injected = await pi.emit('before_agent_start', { systemPrompt: 'BASE' });
      expect(injected.systemPrompt).toContain('[amem] 独立模式');
      expect(injected.systemPrompt).not.toContain('隐藏日志');
    } finally {
      for (const k of ['AMEM_VAULT', 'AMEM_CACHE', 'AMEM_HOST', 'AMEM_CONFIG', 'AMEM_INDEPENDENT']) {
        if (prevEnv[k] === undefined) delete process.env[k];
        else process.env[k] = prevEnv[k];
      }
    }
  });
});
