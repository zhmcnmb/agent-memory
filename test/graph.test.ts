import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { brief } from '../src/core/brief.js';
import type { Config } from '../src/core/config.js';
import { lint } from '../src/core/lint.js';
import { callTool, TOOLS } from '../src/mcp/server.js';
import { remember, update } from '../src/core/records.js';
import { search } from '../src/core/search.js';

function setup(agent = 'codex'): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-g-'));
  mkdirSync(path.join(root, 'vault'));
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent, file: null };
}

describe('graph, expiry, lint', () => {
  it('stores related ids as Obsidian links, returns links both ways, and lets any agent add links', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: '配置文件先校验格式', body: '先调用 parseConfigHeader 再解析内容。' });
    const b = await remember(cfg, { kind: 'fact', title: '路径解析统一转正斜杠', body: 'normalizeWorkspacePath 与跨平台规则一致。', verified_at: '2026-01-02', related: [a.meta.id] });
    expect(readFileSync(path.join(cfg.vault, b.path), 'utf8')).toContain(`related: [ "[[${path.basename(a.path, '.md')}]]" ]`);

    const got = (await callTool(cfg, 'amem_get', { ids: [a.meta.id, b.meta.id, 'les_NOPE'] })) as any[];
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

    const j: string[] = [];
    for (const t of ['一', '二', '三', '四', '五', '六']) j.push((await callTool(cfg, 'amem_journal_add', { project: 'demo-app', title: `第${t}条`, body: 'x' }) as any).id);
    const around = (await callTool(cfg, 'amem_journal_show', { project: 'demo-app', around: j[0], limit: 3 })) as string;
    expect(around).toContain('第一条');
    expect(around).not.toContain('第六条');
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
  });
});
