import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { brief } from '../src/core/brief.js';
import type { Config } from '../src/core/config.js';
import { lint } from '../src/core/lint.js';
import { buildGraph } from '../src/core/links.js';
import type { MemRecord, Meta } from '../src/core/model.js';
import { readReinforce } from '../src/core/reinforce.js';
import { callTool, TOOLS } from '../src/mcp/server.js';
import { get, remember, update } from '../src/core/records.js';
import { search } from '../src/core/search.js';

function setup(agent = 'codex'): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-g-'));
  mkdirSync(path.join(root, 'vault'));
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent, file: null };
}

function note(id: string, title: string, extra: Partial<Meta> = {}, body = ''): MemRecord {
  return { path: `lessons/${id}.md`, body, meta: {
    amv: 1, id, title, kind: 'lesson', scope: 'global', status: 'active',
    source: { agent: 'pi', host: 'h' }, created: '2026-01-01T08:00:00Z', ...extra,
  } };
}

describe('graph, expiry, lint', () => {
  it('ranks lexically; expand only lists linked titles of the top hits', async () => {
    const cfg = setup();
    const a = note('les_seed', 'quartz startup timeout', {}, 'See [[les_old]].');
    const old = note('les_old', 'previous', { status: 'superseded', superseded_by: 'les_b' });
    const b = note('les_b', 'quartz startup details', { related: ['[[les_c]]'] });
    const c = note('les_c', 'quartz startup history');
    const d = note('les_d', 'unrelated memo', { related: ['[[les_seed]]'] });
    const all = [a, old, c, b, d];
    const q = { text: 'quartz startup timeout', limit: 2 };
    const ranked = await search(cfg, q, all);
    expect(ranked.map((h) => h.id)).toEqual(['les_seed', 'les_c']);
    const expanded = await search(cfg, { ...q, expand: true }, all);
    expect(expanded.map((h) => h.id)).toEqual(ranked.map((h) => h.id));
    expect(expanded[0].linked?.map((e) => e.id)).toEqual(['les_b', 'les_d']);
    expect(await search(cfg, { text: 'neutrino resonance' }, all)).toEqual([]);
  });

  it('keeps raw history but resolves live forward/back links through chains, skipping cycles and hidden edges', () => {
    const replaced = (id: string, by: string) => note(id, id, { status: 'superseded', superseded_by: by });
    const a = note('les_a', 'Source', { related: ['[[old]]', '[[mid]]', '[[loop]]', '[[secret]]', '[[expired]]'] });
    const b = note('les_b', 'Live', { supersedes: ['mid'] });
    const old = replaced('old', 'mid');
    const g = buildGraph([a, b, old, replaced('mid', 'les_b'), replaced('loop', 'loop'),
      note('secret', 'Secret', { private: true, related: ['[[les_a]]'] }),
      note('expired', 'Expired', { valid_until: '2020-01-01' })]);
    expect(g.resolve('old')).toBe(old);
    expect(g.links(b).supersedes[0].id).toBe('mid');
    expect(g.links(a).related.map((e) => e.id)).toEqual(['les_b']);
    expect(g.links(b).backlinks.map((e) => e.id)).toEqual(['les_a']);
    expect(g.neighbors('les_a').map((e) => e.id)).toEqual(['les_b']);
  });
  it('stores related ids as Obsidian links, returns links both ways, and lets any agent add links', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: '配置文件先校验格式', body: '先调用 parseConfigHeader 再解析内容。' });
    const b = await remember(cfg, { kind: 'fact', title: '路径解析统一转正斜杠', body: 'normalizeWorkspacePath 与跨平台规则一致。', verified_at: '2026-01-02', related: [a.meta.id] });
    expect(readFileSync(path.join(cfg.vault, b.path), 'utf8')).toContain(`related: [ "[[${path.basename(a.path, '.md')}]]" ]`);

    await callTool(cfg, 'amem_search', { query: '配置文件先校验格式' });
    expect(await readReinforce(cfg.cache)).toEqual({});
    const got = (await callTool(cfg, 'amem_get', { ids: [a.meta.id, b.meta.id, 'les_NOPE'] })) as any[];
    expect((await readReinforce(cfg.cache))[a.meta.id].days).toHaveLength(1);
    expect(got[0].links.backlinks).toMatchObject([{ id: b.meta.id, via: 'related' }]);
    expect(got[1].links.related).toMatchObject([{ id: a.meta.id }]);
    expect(got[2]).toEqual({ id: 'les_NOPE', error: 'not_found' });

    const hits = await search(cfg, { text: '配置文件 校验', expand: true, limit: 1 });
    expect(hits[0]).toMatchObject({ id: a.meta.id, linked: [{ id: b.meta.id }] });
    // stale: verified 2026-01-02, far over 90 days before the test clock
    expect((await search(cfg, { text: '路径解析' }))[0]).toMatchObject({ id: b.meta.id, stale: true });

    const other = { ...cfg, agent: 'pi' };
    const linked = await update(other, a.meta.id, { related: [b.meta.id] });
    expect(linked.meta.updated).toBeUndefined(); // a link is not an edit by pi
    await expect(update(other, a.meta.id, {})).rejects.toThrow(/nothing to update/);
    const card = await remember(cfg, { kind: 'project', title: 'demo-app', body: '项目卡', byHuman: true });
    const c = await update(cfg, b.meta.id, { related: [card.meta.id] });
    expect(c.meta.related).toContain('[[projects/demo-app/project]]');
    expect(((await callTool(cfg, 'amem_get', { id: b.meta.id })) as any).links.related.map((e: any) => e.id)).toContain(card.meta.id);
    await expect(update(other, a.meta.id, { title: 'x' })).rejects.toThrow(/written by codex/);
    expect(TOOLS.find((t) => t.name === 'amem_get')).toMatchObject({ annotations: { readOnlyHint: true } });
    // remember derives scope from the lists; a stray scope cannot contradict them
    const plat = (await callTool(cfg, 'amem_remember', { kind: 'lesson', title: 'Windows 批处理换行', body: 'CRLF 结尾。', scope: 'global', platforms: ['windows'], force: true })) as any;
    expect((await get(cfg, plat.id)).meta).toMatchObject({ scope: 'platform', platforms: ['windows'] });

    const j: string[] = [];
    for (const t of ['一', '二', '三', '四', '五', '六']) j.push((await callTool(cfg, 'amem_journal_add', { project: 'demo-app', title: `第${t}条`, body: 'x' }) as any).id);
    const around = (await callTool(cfg, 'amem_journal_show', { project: 'demo-app', around: j[0], limit: 3 })) as string;
    // independent mode: background kinds only, no earlier conclusions, no writes
    const ind = { independent: true };
    await expect(callTool(cfg, 'amem_journal_add', { project: 'demo-app', title: 'x', body: 'y' }, ind)).rejects.toThrow(/independent mode/);
    await expect(callTool(cfg, 'amem_journal_show', { project: 'demo-app' }, ind)).rejects.toThrow(/independent mode/);
    expect(((await callTool(cfg, 'amem_get', { id: j[0] }, ind)) as any).error).toMatch(/not readable/);
    const bg = (await callTool(cfg, 'amem_search', { query: '第一条', kinds: ['journal', 'fact'] }, ind)) as any;
    expect(typeof bg === 'string' || bg.every((h: any) => h.kind === 'fact')).toBe(true);
    const project = await callTool(cfg, 'amem_get', { id: card.meta.id }) as any;
    expect(project.links.backlinks.filter((e: any) => e.via === 'project')).toHaveLength(0);
    expect(around).toContain('第一条');
    expect(around).not.toContain('第六条');
  });

  it('keeps private journals and project cards out of listings, around, recent hints and brief', async () => {
    const cfg = setup();
    await remember(cfg, { kind: 'project', title: 'hidden-card', body: 'private overview', private: true });
    const r = await remember(cfg, { kind: 'journal', projects: ['P'], title: 'secret journal', body: 'private progress', private: true });
    expect(await callTool(cfg, 'amem_journal_show', {})).toBe('(no entries)');
    await expect(callTool(cfg, 'amem_journal_show', { project: 'P', around: r.meta.id })).rejects.toThrow(/no journal/);
    const added = await callTool(cfg, 'amem_journal_add', { project: 'P', title: 'visible', body: 'public' });
    expect(JSON.stringify(added)).not.toMatch(/secret journal|hidden-card/);
    expect(await callTool(cfg, 'amem_get', { id: r.meta.id })).not.toHaveProperty('body');
    const b = await brief(cfg, { agent: 'pi', cwd: cfg.vault, env: { AMEM_PROJECT: 'hidden-card' } });
    expect(b.text).not.toContain('private overview');
    expect((await brief(cfg, { agent: 'pi', cwd: cfg.vault, env: {} })).text).not.toMatch(/hidden-card|secret journal/);
  });

  it('hides expired records from brief and search, rejects bad dates, and lint reports what brief skips', async () => {
    const cfg = setup();
    await expect(remember(cfg, { kind: 'lesson', title: '坏日期', body: 'x', valid_until: '2026-02-30' })).rejects.toThrow(/valid_until/);
    const old = await remember(cfg, { kind: 'lesson', title: '临时绕过驱动问题', body: '驱动修复前先降级。', valid_until: '2020-01-01' });
    expect(await search(cfg, { text: '临时绕过驱动' })).toEqual([]);
    expect((await search(cfg, { text: '临时绕过驱动', all: true }))[0]).toMatchObject({ id: old.meta.id, expired: true });
    expect((await brief(cfg, { agent: 'codex', cwd: cfg.vault, env: {} })).text).not.toContain('临时绕过');

    await update(cfg, old.meta.id, { valid_until: null });
    expect((await search(cfg, { text: '临时绕过驱动' }))[0]?.id).toBe(old.meta.id);
    await update(cfg, old.meta.id, { valid_until: '2020-01-01' });
    const f = path.join(cfg.vault, old.path);
    writeFileSync(f, readFileSync(f, 'utf8').replace('驱动修复前先降级。', '见 [[不存在的笔记]]。'));
    const issues = await lint(cfg);
    expect(issues).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: 'warn', msg: 'broken link [[不存在的笔记]]' }),
      expect.objectContaining({ level: 'info', msg: expect.stringMatching(/^expired 2020-01-01/) }),
    ]));

    // lint also reports corrupt .amv.json, broken rules frontmatter, and sync conflict copies in skills/
    writeFileSync(path.join(cfg.vault, '.amv.json'), '{invalid');
    mkdirSync(path.join(cfg.vault, 'rules'), { recursive: true });
    writeFileSync(path.join(cfg.vault, 'rules', 'bad.md'), '---\ntargets: [unclosed\n---\nx\n');
    mkdirSync(path.join(cfg.vault, 'skills', 'demo'), { recursive: true });
    writeFileSync(path.join(cfg.vault, 'skills', 'demo', 'SKILL (1).md'), 'conflict');
    const managed = await lint(cfg);
    expect(managed).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: 'error', path: '.amv.json' }),
      expect.objectContaining({ level: 'error', path: 'rules/bad.md' }),
      expect.objectContaining({ level: 'warn', path: 'skills/demo/SKILL (1).md' }),
    ]));

    // lint reports stranded journals and mislocated project cards, and handles BOM .amv.json
    writeFileSync(path.join(cfg.vault, '.amv.json'), '\uFEFF{"amv":1}\n');
    mkdirSync(path.join(cfg.vault, 'projects', 'WrongProj', 'journal'), { recursive: true });
    writeFileSync(
      path.join(cfg.vault, 'projects', 'WrongProj', 'journal', '20261215-h-12345678-x.md'),
      '---\namv: 1\nid: jnl_01M9HYSNPHABF18HSGZR9Y7X28\nkind: journal\ntitle: 错位日志\nstatus: active\nscope: project\nprojects: [ RightProj ]\nsource: { agent: codex, host: h }\ncreated: 2026-12-15T10:00:00+08:00\n---\n- 做了：x\n',
    );
    const stranded = await lint(cfg);
    expect(stranded.filter((i) => i.path === '.amv.json')).toEqual([]);
    expect(stranded).toEqual(expect.arrayContaining([
      expect.objectContaining({ level: 'error', msg: expect.stringMatching(/sits outside projects\/RightProj\/journal\//) }),
    ]));
  });

  it('lint checks project overview brief limits and zero-LLM rule-vs-preference duplication without false positives', async () => {
    const cfg = setup();
    // M5: project overview line & char limits (8 lines / 400 chars)
    await remember(cfg, { kind: 'project', title: 'OkProj', body: Array(8).fill('- 短行').join('\n'), byHuman: true });
    await remember(cfg, { kind: 'project', title: 'ManyLines', body: Array(9).fill('- 超行').join('\n'), byHuman: true });
    await remember(cfg, { kind: 'project', title: 'ManyChars', body: '字'.repeat(401), byHuman: true });
    await remember(cfg, { kind: 'project', title: 'PrivOver', body: '字'.repeat(500), private: true, byHuman: true });

    // M7b: rules/*.md vs active non-expired global preferences
    mkdirSync(path.join(cfg.vault, 'rules'), { recursive: true });
    writeFileSync(
      path.join(cfg.vault, 'rules', 'personal-rules.md'),
      [
        '---',
        'title: 个人通用规则',
        'targets: { host-a: "~/.pi/agent/AGENTS.md" }',
        '---',
        '# 用户规则',
        '',
        '- 无自动转码 Hook 时，不直接读 BMP 原图，先无损转 PNG 到任务临时目录再看（不改尺寸）。',
        '- 搜索文本用 `rg`（不用 `Select-String`/`Get-ChildItem -Recurse`），语法结构用 `ast-grep`。',
        '- 清理文件走 `windows-cleanup` 技能；默认保留原始数据、模型、配置。',
        '- 文本 API 显式指定编码；保持原有编码、BOM、行尾、缩进与风格。',
        '- Always run `npm test` before pushing.',
        '- Default timeout is 180 seconds.',
        '',
      ].join('\n'),
    );

    const dupExact = await remember(cfg, {
      kind: 'preference',
      title: '不直接读 BMP 原图',
      body: '无自动转码 Hook 时，不直接读 BMP 原图，先无损转 PNG 到任务临时目录再看（不改尺寸）。',
      force: true,
    });
    const dupReword = await remember(cfg, {
      kind: 'preference',
      title: '搜索工具',
      body: '搜索文本用 rg（不用 Select-String 或 Get-ChildItem -Recurse），语法结构用 ast-grep。',
      force: true,
    });
    const dupMulti = await remember(cfg, {
      kind: 'preference',
      title: '清理与编码',
      body: '清理文件走 windows-cleanup 技能；文本 API 显式指定编码。',
      force: true,
    });
    const dupEn = await remember(cfg, {
      kind: 'preference',
      title: 'Run tests',
      body: 'Always run npm test before pushing code.',
      force: true,
    });
    // must NOT be flagged: half-overlap with unique clause, polarity/negation flip, number diff, project-scoped, expired, private
    const halfOverlap = await remember(cfg, {
      kind: 'preference',
      title: '编码与缓存',
      body: '文本 API 显式指定编码，保持原有编码、BOM、行尾、缩进与风格；pip/npm 缓存放 D 盘。',
      force: true,
    });
    const negZh = await remember(cfg, {
      kind: 'preference',
      title: '直接读 BMP',
      body: '无自动转码 Hook 时，直接读 BMP 原图，不用转 PNG 到任务临时目录再看。',
      force: true,
    });
    const negEn = await remember(cfg, {
      kind: 'preference',
      title: 'Skip tests',
      body: 'Never run npm test before pushing.',
      force: true,
    });
    const numDiff = await remember(cfg, {
      kind: 'preference',
      title: 'Long timeout',
      body: 'Default timeout is 900 seconds.',
      force: true,
    });
    const projScoped = await remember(cfg, {
      kind: 'preference',
      title: '项目内测试规则',
      body: 'Always run npm test before pushing.',
      projects: ['OkProj'],
      force: true,
    });
    const expiredDup = await remember(cfg, {
      kind: 'preference',
      title: '过期重复偏好',
      body: 'Always run npm test before pushing.',
      valid_until: '2020-01-01',
      force: true,
    });
    const privateDup = await remember(cfg, {
      kind: 'preference',
      title: '私密重复偏好',
      body: 'Always run npm test before pushing.',
      private: true,
      force: true,
    });

    const issues = await lint(cfg);
    const ovIssues = issues.filter((i) => i.msg.includes('project overview exceeds brief limit'));
    expect(ovIssues.every((i) => i.level === 'info')).toBe(true);
    expect(ovIssues.map((i) => i.path).sort()).toEqual(['projects/ManyChars/project.md', 'projects/ManyLines/project.md']);

    const dupIssues = issues.filter((i) => i.msg.includes('global preference appears covered by'));
    expect(dupIssues.every((i) => i.level === 'info')).toBe(true);
    expect(dupIssues.map((i) => i.path).sort()).toEqual([dupEn.path, dupExact.path, dupMulti.path, dupReword.path].sort());
    for (const nonDup of [halfOverlap, negZh, negEn, numDiff, projScoped, expiredDup, privateDup]) {
      expect(dupIssues.some((i) => i.path === nonDup.path)).toBe(false);
    }
  });
});
