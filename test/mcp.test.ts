import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('amem-mcp over stdio', () => {
  it('lists 8 tools (no amem_brief for a hooked host), writes and finds Chinese, returns duplicates', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-m-'));
    mkdirSync(path.join(root, 'vault'));
    const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/mcp/server.js');
    const p = spawn(process.execPath, [server, '--agent', 'codex'], {
      cwd: root,
      env: { ...process.env, AMEM_VAULT: path.join(root, 'vault'), AMEM_CACHE: path.join(root, 'cache'), AMEM_HOST: 'host-a', AMEM_CONFIG: path.join(root, 'none.json') },
    });
    const pending = new Map<number, (v: any) => void>();
    createInterface({ input: p.stdout }).on('line', (l) => {
      const m = JSON.parse(l);
      pending.get(m.id)?.(m);
    });
    let id = 0;
    const rpc = (method: string, params?: object) =>
      new Promise<any>((res) => {
        pending.set(++id, res);
        p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    const call = async (name: string, args: object) => {
      const r = (await rpc('tools/call', { name, arguments: args })).result;
      const text = r.content[0].text;
      return { isError: !!r.isError, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };

    const initRes = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} });
    expect(initRes.result.serverInfo.name).toBe('amem');
    expect(initRes.result.instructions).toContain('amem_search');
    p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const tools = (await rpc('tools/list')).result.tools.map((t: any) => t.name);
    expect(tools).toHaveLength(8);
    expect(tools).not.toContain('amem_brief');
    expect(tools).not.toContain('amem_approve');

    const w = await call('amem_remember', { kind: 'lesson', title: 'Redis 缓存并发击穿', body: '先加互斥锁保护热点键。', platforms: ['windows'] });
    expect(w.isError).toBe(false);
    expect((await call('amem_search', { query: '缓存击穿' })).json[0].id).toBe(w.json.id);
    expect((await call('amem_get', { id: w.json.id })).json.body).toBe('先加互斥锁保护热点键。\n');

    expect((await call('amem_remember', { kind: 'preference', title: '回答先给结论', body: '先结论后证据。' })).json.status).toBe('active');
    expect((await call('amem_remember', { kind: 'journal', title: 'x', body: 'y' })).isError).toBe(true);

    const dup = await call('amem_remember', { kind: 'lesson', title: 'Redis 缓存并发击穿', body: '先加互斥锁保护热点键。' });
    expect(dup.isError).toBe(true);
    expect(dup.json.possible_duplicates[0].id).toBe(w.json.id);

    const j1 = await call('amem_journal_add', { project: 'P', title: '完成 MCP 联调', body: '- 做了：MCP' });
    expect(j1.json.note).toMatch(/new project P: card created/);
    expect((await call('amem_journal_show', { project: 'P' })).text).toMatch(new RegExp(`· codex · 完成 MCP 联调 \\(${j1.json.id}\\)`));
    // the server's cwd is not the agent's workspace: no guessing
    expect((await call('amem_journal_add', { title: 'no project', body: '-' })).json.message).toMatch(/missing project/);
    // follow-up progress replaces the previous entry instead of piling up
    const j2 = await call('amem_journal_add', { project: 'P', title: 'MCP 联调上线', body: '- 做了：上线', supersedes: [j1.json.id] });
    expect(j2.json.supersedes).toEqual([j1.json.id]);
    expect((await call('amem_journal_show', { project: 'P' })).text).not.toMatch(/完成 MCP 联调/);
    // a replacement takes over a live record of its own chain and project only
    expect((await call('amem_journal_add', { project: 'P', title: 'x', body: '-', supersedes: [w.json.id] })).json.message).toMatch(/a journal cannot supersede it/);
    expect((await call('amem_journal_add', { project: 'P', title: 'x', body: '-', supersedes: [j1.json.id] })).json.message).toMatch(/already superseded by/);
    expect((await call('amem_journal_add', { project: 'Q', title: 'x', body: '-', supersedes: [j2.json.id] })).json.message).toMatch(/belongs to project P/);
    expect((await call('amem_search', { query: 'zzzqqq' })).text).toMatch(/^\(no hits\)/);

    // consolidation: new records come with their likely duplicates; a multi-merge keeps both sources traceable
    const w2 = await call('amem_remember', { kind: 'lesson', title: '缓存击穿先加互斥锁', body: 'Redis 热点键击穿：加互斥锁防回源风暴。', force: true });
    const plan = (await call('amem_consolidate', {})).json;
    expect(plan.items.find((i: any) => i.id === w2.json.id).neighbors[0].id).toBe(w.json.id);
    const m = await call('amem_supersede', { old_ids: [w.json.id, w2.json.id], title: 'Redis 缓存击穿先加互斥锁', body: 'Redis 热点键击穿：先加互斥锁防回源风暴。' });
    expect(m.json.supersedes).toEqual([w.json.id, w2.json.id]);
    expect((await call('amem_get', { id: w2.json.id })).json.meta).toMatchObject({ status: 'superseded', superseded_by: m.json.id });
    expect((await call('amem_supersede', { title: 't', body: 'b' })).isError).toBe(true);
    await call('amem_consolidate', { done: true });
    expect((await call('amem_consolidate', {})).json).toMatchObject({ added: 0, items: [] });

    // supersede force=true bypasses 3rd near-duplicate, and cross-kind merge works with explicit kind
    const d1 = await call('amem_remember', { kind: 'lesson', title: '日志写入要显式编码 UTF8', body: '在 Windows 上写入文件必须显式指定 UTF8 编码。' });
    const d2 = await call('amem_remember', { kind: 'lesson', title: '日志写入需显式指定 UTF8', body: 'Windows 下写入文件必须显式指定 UTF8 编码。', force: true });
    const d3 = await call('amem_remember', { kind: 'fact', title: '文件写入需显式指定 UTF8', body: 'Windows 上写入文本必须显式指定 UTF8 编码。', verified_at: '2026-12-15', force: true });
    // merging d1 + d2 collides with d3 unless force=true
    const blocked = await call('amem_supersede', { old_ids: [d1.json.id, d2.json.id], title: '日志写入显式指定 UTF8', body: 'Windows 下写入文本文件必须显式指定 UTF8 编码。' });
    expect(blocked.isError).toBe(true);
    expect(blocked.json.code).toBe('conflict');
    const forced = await call('amem_supersede', { old_ids: [d1.json.id, d2.json.id], title: '日志写入显式指定 UTF8', body: 'Windows 下写入文本文件必须显式指定 UTF8 编码。', force: true });
    expect(forced.isError).toBe(false);
    const cross = await call('amem_supersede', { old_ids: [forced.json.id, d3.json.id], kind: 'lesson', title: '文本写入必须显式指定 UTF8 编码', body: 'Windows 文本 I/O 显式指定 UTF8。', force: true });
    expect(cross.isError).toBe(false);

    // journal add canonicalizes case/alias mismatch and surfaces recent_same_project within 24h
    const { remember: coreRemember } = await import('../src/core/records.js');
    const cfgObj = { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent: 'codex', file: null };
    await coreRemember(cfgObj, { kind: 'project', title: 'Alpha-LED', body: '阿尔法项目', extra: { aliases: ['阿尔法'] }, byHuman: true });
    const jAlias = await call('amem_journal_add', { project: '阿尔法', title: '完成标定', body: '- 做了：标定' });
    expect(jAlias.isError).toBe(false);
    expect(jAlias.json).toMatchObject({ project: 'Alpha-LED', resolved_from: '阿尔法' });
    expect(jAlias.json.warning).toBeUndefined();
    const jCase = await call('amem_journal_add', { project: 'alpha-led', title: '复核标定', body: '- 做了：复核' });
    expect(jCase.json).toMatchObject({ project: 'Alpha-LED', resolved_from: 'alpha-led' });
    expect(jCase.json.recent_same_project[0].id).toBe(jAlias.json.id);

    // M8: 7d recent_same_project window (includes 3d-old, excludes 10d-old, caps at 3, omitted when topic_key auto-supersedes)
    const nowMs = Date.now();
    const isoOffset = (daysAgo: number) => new Date(nowMs - daysAgo * 86_400_000).toISOString();
    const j10d = await coreRemember(cfgObj, { kind: 'journal', title: '十天前进展', body: '- 做了：旧', projects: ['Win7D'], created: isoOffset(10) });
    const j3d = await coreRemember(cfgObj, { kind: 'journal', title: '三天前进展', body: '- 做了：三日', projects: ['Win7D'], created: isoOffset(3) });
    const j2d = await coreRemember(cfgObj, { kind: 'journal', title: '两天前进展', body: '- 做了：二日', projects: ['Win7D'], created: isoOffset(2) });
    const j1d = await coreRemember(cfgObj, { kind: 'journal', title: '一天前进展', body: '- 做了：一日', projects: ['Win7D'], created: isoOffset(1) });
    const j0d = await coreRemember(cfgObj, { kind: 'journal', title: '半天前进展', body: '- 做了：半日', projects: ['Win7D'], created: isoOffset(0.5), topic_key: 'task/a' });
    const jCheck7d = await call('amem_journal_add', { project: 'Win7D', title: '今日新增', body: '- 做了：今日' });
    expect(jCheck7d.json.recent_same_project).toHaveLength(3);
    expect(jCheck7d.json.recent_same_project.map((x: any) => x.id)).toEqual([j0d.meta.id, j1d.meta.id, j2d.meta.id]);
    expect(jCheck7d.json.recent_same_project.some((x: any) => x.id === j10d.meta.id)).toBe(false);
    // standalone 3d-old journal (outside 24h, inside 7d) is surfaced
    const jSolo3d = await coreRemember(cfgObj, { kind: 'journal', title: '三日前单条', body: '- 做了：三日', projects: ['Solo7D'], created: isoOffset(3) });
    await coreRemember(cfgObj, { kind: 'journal', title: '九日前单条', body: '- 做了：九日', projects: ['Solo7D'], created: isoOffset(9) });
    const jSoloAdd = await call('amem_journal_add', { project: 'Solo7D', title: '新进展', body: '- 做了：新' });
    expect(jSoloAdd.json.recent_same_project).toEqual([{ id: jSolo3d.meta.id, title: '三日前单条' }]);
    expect(j3d.meta.id).toBeTruthy();
    // topic_key auto-supersede omits recent_same_project
    const jTopicRep = await call('amem_journal_add', { project: 'Win7D', title: '同主题续接', body: '- 做了：续接', topic_key: 'task/a' });
    expect(jTopicRep.json.supersedes).toEqual([j0d.meta.id]);
    expect(jTopicRep.json.recent_same_project).toBeUndefined();

    // rejecting supersede on project card via MCP
    const prjSup = await call('amem_supersede', { old_id: 'prj_Alpha-LED', title: 'Hack', body: 'x', projects: ['Hack'] });
    expect(prjSup.isError).toBe(true);
    expect(prjSup.json.code).toBe('forbidden');

    // tolerant parameter parsing (comma-separated tags, string limit) & 0-hit scope echo
    const flex = await call('amem_remember', { kind: 'lesson', title: '训练默认开启 AMP 混合精度', body: 'ViT 训练默认开启 AMP。', tags: 'amp，training, mixed' });
    expect(flex.isError).toBe(false);
    expect((await call('amem_get', { id: flex.json.id })).json.meta.tags).toEqual(['amp', 'training', 'mixed']);
    expect((await call('amem_search', { query: 'AMP', limit: '1' })).json).toHaveLength(1);
    const miss = await call('amem_search', { query: 'zzzqqq', kinds: 'fact', project: 'Alpha-LED' });
    expect(miss.text).toContain('looked in: project=Alpha-LED, kinds=fact');

    // contradicting neighbor is not falsely blocked as duplicate, and carries possible_conflict: true
    const opp = await call('amem_remember', { kind: 'lesson', title: '训练默认关闭 AMP 混合精度', body: 'ViT 训练默认关闭 AMP。' });
    expect(opp.isError).toBe(false);
    expect(opp.json.neighbors.some((n: any) => n.id === flex.json.id && n.possible_conflict === true)).toBe(true);

    // projectFilesNote when saving a project decision in a project whose root has AGENTS.md
    const projDir = path.join(root, 'repo-with-agents');
    mkdirSync(projDir, { recursive: true });
    const { writeFileSync } = await import('node:fs');
    writeFileSync(path.join(projDir, 'AGENTS.md'), '# Repo rules\n');
    await coreRemember(cfgObj, { kind: 'project', title: 'RepoWithAgents', body: '', extra: { paths: { 'host-a': projDir } }, byHuman: true });
    const dec = await call('amem_remember', { kind: 'decision', title: '模块命名统一用 PascalCase', body: '新模块名统一采用 PascalCase。', projects: ['RepoWithAgents'] });
    expect(dec.json.project_files_note).toContain('AGENTS.md');
    p.kill();
  }, 30_000);

  it('enforces AMEM_INDEPENDENT=1 over stdio: narrows tools, forces independent brief for unhooked hosts, redacts non-bg body wikilinks', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-mi-'));
    const vault = path.join(root, 'vault');
    const cache = path.join(root, 'cache');
    mkdirSync(vault);
    const { remember: coreRemember } = await import('../src/core/records.js');
    const cfgObj = { vault, cache, host: 'host-a', agent: 'claude', file: null };
    await coreRemember(cfgObj, { kind: 'project', title: 'P', body: '项目概览', extra: { paths: { 'host-a': root } }, byHuman: true });
    const les = await coreRemember(cfgObj, { kind: 'lesson', title: '前轮踩坑结论', body: '不能让独立 worker 看到。', projects: ['P'] });
    const fctOk = await coreRemember(cfgObj, { kind: 'fact', title: '公开背景事实', body: '数据口径 A。', verified_at: '2026-12-15', projects: ['P'] });
    const fctLink = await coreRemember(cfgObj, {
      kind: 'fact',
      title: '含链接背景事实',
      body: `参考 [[${path.basename(fctOk.path, '.md')}]] 和 [[${path.basename(les.path, '.md')}]].`,
      verified_at: '2026-12-15',
      projects: ['P'],
    });
    await coreRemember(cfgObj, { kind: 'journal', title: '前轮日志', body: '- 做了：敏感进展', projects: ['P'] });

    const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/mcp/server.js');
    const spawnMcp = (agent: string) => {
      const p = spawn(process.execPath, [server, '--agent', agent], {
        cwd: root,
        env: { ...process.env, AMEM_VAULT: vault, AMEM_CACHE: cache, AMEM_HOST: 'host-a', AMEM_CONFIG: path.join(root, 'none.json'), AMEM_INDEPENDENT: '1' },
      });
      const pending = new Map<number, (v: any) => void>();
      createInterface({ input: p.stdout }).on('line', (l) => {
        const m = JSON.parse(l);
        pending.get(m.id)?.(m);
      });
      let id = 0;
      const rpc = (method: string, params?: object) =>
        new Promise<any>((res) => {
          pending.set(++id, res);
          p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        });
      return { p, rpc };
    };

    // hooked host sees only search + get
    const hooked = spawnMcp('codex');
    const hookedTools = (await hooked.rpc('tools/list')).result.tools.map((t: any) => t.name);
    expect(hookedTools).toEqual(['amem_search', 'amem_get']);
    const got = JSON.parse((await hooked.rpc('tools/call', { name: 'amem_get', arguments: { id: fctLink.meta.id } })).result.content[0].text);
    expect(got.body).toContain(path.basename(fctOk.path, '.md'));
    expect(got.body).not.toContain(path.basename(les.path, '.md'));
    expect(got.body).toContain('[redacted-link]');
    hooked.p.kill();

    // unhooked host (dsh) gets amem_brief too, and amem_brief stays strictly independent even for a non-independent cwd
    const unhooked = spawnMcp('dsh');
    const unhookedTools = (await unhooked.rpc('tools/list')).result.tools.map((t: any) => t.name);
    expect(unhookedTools).toEqual(['amem_brief', 'amem_search', 'amem_get']);
    const bText = (await unhooked.rpc('tools/call', { name: 'amem_brief', arguments: { cwd: root } })).result.content[0].text;
    expect(bText).toMatch(/^\[amem\] 独立模式/);
    expect(bText).not.toContain('前轮日志');
    expect(bText).not.toContain('项目概览');
    unhooked.p.kill();
  }, 30_000);
});
