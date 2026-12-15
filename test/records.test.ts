import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.js';
import { importJournal, journalEntries, renderJournal, addJournal } from '../src/core/journal.js';
import { normalizeRemote, resolveProject } from '../src/core/project.js';
import { approve, archive, get, remember, supersede, update } from '../src/core/records.js';

function setup(agent = 'codex'): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-r-'));
  mkdirSync(path.join(root, 'vault'));
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent, file: null };
}

describe('records', () => {
  it('agent preferences go live; a proposed replacement retires the old one only on approve', async () => {
    const cfg = setup();
    expect((await remember(cfg, { kind: 'preference', title: '回答先给结论', body: '先结论后证据。' })).meta.status).toBe('active');
    const p1 = await remember(cfg, { kind: 'preference', title: 'SQLite 优先用 WAL', body: '先开启 WAL 模式。', status: 'proposed' });
    await approve(cfg, p1.meta.id);
    expect((await get(cfg, p1.meta.id)).meta).toMatchObject({ status: 'active', approved_by: 'human' });

    await expect(update(cfg, p1.meta.id, { body: '改掉' })).rejects.toThrow(/approved preference/);

    const p2 = await remember(cfg, { kind: 'preference', title: 'SQLite 优先用 WAL（含同步）', body: '…', supersedes: [p1.meta.id], status: 'proposed' });
    expect((await get(cfg, p1.meta.id)).meta.status).toBe('active');
    await approve(cfg, p2.meta.id);
    expect((await get(cfg, p1.meta.id)).meta).toMatchObject({ status: 'superseded', superseded_by: p2.meta.id });
  });

  it('active lessons supersede immediately; archive moves the file and keeps it', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: '旧结论', body: 'x', platforms: ['windows'] });
    expect(a.meta.scope).toBe('platform');
    const b = await remember(cfg, { kind: 'lesson', title: '新结论', body: 'y', supersedes: [a.meta.id] });
    expect((await get(cfg, a.meta.id)).meta.status).toBe('superseded');
    const ar = await archive(cfg, b.meta.id);
    expect(ar.path.startsWith('_archive/lessons/')).toBe(true);
    expect(existsSync(path.join(cfg.vault, b.path))).toBe(false);
    expect((await get(cfg, b.meta.id)).meta.status).toBe('archived');
  });

  it('extra cannot forge core fields; approve checks supersedes before activating', async () => {
    const cfg = setup();
    await expect(remember(cfg, { kind: 'preference', title: 't', body: 'x', extra: { status: 'active' } })).rejects.toThrow(/core fields: status/);
    const p = await remember(cfg, { kind: 'preference', title: '新偏好', body: 'x', status: 'proposed' });
    const { promises: fs } = await import('node:fs');
    const file = path.join(cfg.vault, p.path);
    await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace('status: proposed', 'status: proposed\nsupersedes: [ pref_MISSING00 ]'));
    await expect(approve(cfg, p.meta.id)).rejects.toThrow(/no record/);
    expect((await get(cfg, p.meta.id)).meta.status).toBe('proposed');
  });

  it('agents edit only their own notes', async () => {
    const cfg = setup('codex');
    const a = await remember(cfg, { kind: 'lesson', title: 'codex 写的', body: 'x' });
    await expect(update({ ...cfg, agent: 'pi' }, a.meta.id, { body: 'y' })).rejects.toThrow(/use supersede/);
    await expect(update(cfg, a.meta.id, { body: 'y' })).resolves.toBeTruthy();
    await expect(update({ ...cfg, agent: 'pi' }, a.meta.id, { body: 'z' }, { byHuman: true })).resolves.toBeTruthy();
  });

  it('rejects secrets, bad schema, unknown supersedes and long journals', async () => {
    const cfg = setup();
    await expect(remember(cfg, { kind: 'lesson', title: 't', body: 'token ' + 'sk-ant-' + 'abcdefghijklmnopqrstuvwxyz' })).rejects.toThrow(/secret/);
    await expect(remember(cfg, { kind: 'fact', title: 't', body: 'x' })).rejects.toThrow(/verified_at/);
    await expect(remember(cfg, { kind: 'lesson', title: 't', body: 'x', supersedes: ['les_NOPE0000'] })).rejects.toThrow(/no record/);
    await expect(addJournal(cfg, 'P', 't', '1\n2\n3\n4\n5\n6')).rejects.toThrow(/at most 5/);
  });

  it('finds and updates a record even after hand-renaming its file without the id suffix', async () => {
    const cfg = setup();
    const rec = await remember(cfg, { kind: 'lesson', title: '原始笔记', body: '内容 A' });
    const renamed = 'lessons/custom-name-in-obsidian.md';
    renameSync(path.join(cfg.vault, rec.path), path.join(cfg.vault, renamed));
    expect((await get(cfg, rec.meta.id)).path).toBe(renamed);
    const updated = await update(cfg, rec.meta.id, { body: '内容 B' });
    expect(updated.path).toBe(renamed);
    expect(updated.body).toBe('内容 B\n');
  });

  it('enforces journal line limits and immutability of journal/project scope/projects on update, plus private guards', async () => {
    const cfg = setup('claude');
    const j = await addJournal(cfg, 'P', '初始日志', '- 做了：A');
    await expect(update(cfg, j.meta.id, { body: '1\n2\n3\n4\n5\n6' })).rejects.toThrow(/at most 5/);
    await expect(update(cfg, j.meta.id, { projects: ['Q'] })).rejects.toThrow(/cannot change scope or projects/);
    await expect(update(cfg, j.meta.id, { scope: 'global' })).rejects.toThrow(/cannot change scope or projects/);
    const card = await remember(cfg, { kind: 'project', title: 'P', body: '概览', byHuman: true });
    await expect(update(cfg, card.meta.id, { projects: ['Q'] }, { byHuman: true })).rejects.toThrow(/cannot change scope or projects/);

    const priv = await remember(cfg, { kind: 'lesson', title: '私密记录', body: '仅本人可见', private: true });
    await expect(update(cfg, priv.meta.id, { body: '改掉' })).rejects.toThrow(/private/);
    await expect(supersede(cfg, [priv.meta.id], { title: '公开化', body: '尝试取代' })).rejects.toThrow(/private/);
    await expect(update(cfg, priv.meta.id, { body: '人工改' }, { byHuman: true })).resolves.toBeTruthy();
  });

  it('approve checks assertSupersedable before activating proposed replacements', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: '规则 A', body: '旧规则 A' });
    const prop = await remember(cfg, { kind: 'lesson', title: '提议 B', body: '替代 A 的提议', supersedes: [a.meta.id], status: 'proposed' });
    // someone else supersedes A before prop is approved
    await remember(cfg, { kind: 'lesson', title: '紧急 C', body: '先取代了 A', supersedes: [a.meta.id], force: true });
    await expect(approve(cfg, prop.meta.id)).rejects.toThrow(/already superseded/);
    expect((await get(cfg, prop.meta.id)).meta.status).toBe('proposed');
  });

  it('supersede handles cross-kind merge, mixed-scope guard, host union, force, and blocks agent supersede of project cards', async () => {
    const cfg = setup();
    const card = await remember(cfg, { kind: 'project', title: 'P', body: '项目卡', byHuman: true });
    await expect(supersede(cfg, [card.meta.id], { title: 'P2', body: '覆盖', projects: ['P2'] })).rejects.toThrow(/project card/);

    // cross-kind merge within knowledge chain
    const l1 = await remember(cfg, { kind: 'lesson', title: '接口延迟高', body: '旧结论 1', projects: ['P'], evidence: ['ev1.md'], tags: ['perf'] });
    const f1 = await remember(cfg, { kind: 'fact', title: '接口超时固定 3 秒', body: '实测 3 秒', projects: ['P'], verified_at: '2026-10-01', evidence: ['ev2.md'] });
    await expect(supersede(cfg, [l1.meta.id, f1.meta.id], { title: '合并', body: '合并内容' })).rejects.toThrow(/mixed kinds/);
    const merged = await supersede(cfg, [l1.meta.id, f1.meta.id], { kind: 'fact', title: '接口超时与延迟结论', body: '合并后的事实记录。' });
    expect(merged.meta.kind).toBe('fact');
    expect(merged.meta.verified_at).toBe('2026-10-01');
    expect(merged.meta.evidence).toEqual(['ev1.md', 'ev2.md']);
    expect(merged.meta.tags).toEqual(['perf']);

    // mixed non-global scopes require explicit scope; widening to global drops old projects
    const pRec = await remember(cfg, { kind: 'lesson', title: '项目级记录', body: '针对项目 P 的经验。', scope: 'project', projects: ['P'] });
    const plRec = await remember(cfg, { kind: 'lesson', title: '平台级记录', body: '针对 Windows 的经验。', scope: 'platform', platforms: ['windows'] });
    await expect(supersede(cfg, [pRec.meta.id, plRec.meta.id], { title: '混合作用域', body: '合并体。' })).rejects.toThrow(/mixed scopes/);
    const widened = await supersede(cfg, [pRec.meta.id, plRec.meta.id], { scope: 'global', title: '升级为全局经验', body: '全局适用。' });
    expect(widened.meta.scope).toBe('global');
    expect(widened.meta.projects).toBeUndefined();

    // host scope union
    const h1 = await remember(cfg, { kind: 'lesson', title: '主机一规则', body: '规则一。', scope: 'host', hosts: ['host-a'] });
    const h2 = await remember(cfg, { kind: 'lesson', title: '主机二规则', body: '规则二。', scope: 'host', hosts: ['host-b'], force: true });
    const hMerged = await supersede(cfg, [h1.meta.id, h2.meta.id], { title: '双主机规则', body: '同时适用两台主机。', force: true });
    expect(hMerged.meta.hosts).toEqual(['host-a', 'host-b']);
  });
});

describe('journal', () => {
  it('orders by instant across UTC offsets', async () => {
    const cfg = setup();
    const mk = (title: string, created: string) => remember(cfg, { kind: 'journal', title, body: '-', projects: ['P'], created });
    await mk('上海晚', '2026-12-11T09:00:00+08:00'); // 01:00Z
    await mk('洛杉矶早', '2026-12-10T18:00:00-08:00'); // 02:00Z, later
    expect((await journalEntries(cfg, 'P')).map((r) => r.meta.title)).toEqual(['洛杉矶早', '上海晚']);
  });

  it('imports an old journal.md once, keeping order and agents', async () => {
    const cfg = setup('claude');
    const f = path.join(cfg.vault, '..', 'journal.md');
    writeFileSync(
      f,
      '﻿# 项目日志\r\n\r\n## 2026-12-11 · codex · 第三条\r\n- 做了：c\r\n\r\n## 2026-12-11 · claude · 第二条\r\n- 做了：b\r\n\r\n## 2026-12-09 · pi · 第一条\r\n- 做了：a\r\n',
    );
    expect(await importJournal(cfg, f, 'demo-app')).toEqual({ imported: 3, skipped: 0, unparsed: [] });
    expect(await importJournal(cfg, f, 'demo-app')).toEqual({ imported: 0, skipped: 3, unparsed: [] });
    const text = renderJournal(await journalEntries(cfg, 'demo-app'));
    expect(text.replace(/ \(jnl_\w+\)/g, '')).toBe('## 2026-12-11 · codex · 第三条\n- 做了：c\n\n## 2026-12-11 · claude · 第二条\n- 做了：b\n\n## 2026-12-09 · pi · 第一条\n- 做了：a');
  });
});

describe('project resolver', () => {
  it('env > card path (longest) > git remote > dir name/alias > none', async () => {
    const cfg = setup();
    const work = path.join(cfg.vault, '..', 'work');
    const deep = path.join(work, 'demo-app', 'Tools', 'x');
    mkdirSync(deep, { recursive: true });
    await remember(cfg, { kind: 'project', title: 'demo-app', body: '', extra: { aliases: ['门户应用'], paths: { 'host-a': path.join(work, 'demo-app') } } });
    await remember(cfg, { kind: 'project', title: 'Tools', body: '', extra: { paths: { 'host-a': path.join(work, 'demo-app', 'Tools') } } });
    await remember(cfg, { kind: 'project', title: 'remote-only', body: '', extra: { git_remote: 'git@github.com:Owner/Repo.git' } });

    expect(await resolveProject(cfg, deep, {})).toMatchObject({ projectId: 'Tools', source: 'card-path' });
    const multi = path.join(work, 'data', 'sub');
    mkdirSync(multi, { recursive: true });
    await remember(cfg, { kind: 'project', title: 'SubApp', body: '', extra: { paths: { 'host-a': [multi, path.join(work, 'demo-app', 'Tools', 'x', 'sub')] } } });
    expect(await resolveProject(cfg, multi, {})).toMatchObject({ projectId: 'SubApp' });
    expect(await resolveProject(cfg, deep, { AMEM_PROJECT: 'X' })).toMatchObject({ projectId: 'X', source: 'env' });
    // the same directory reached through a symlink still matches the card path
    if (process.platform !== 'win32') {
      const link = path.join(work, 'link-to-demo');
      symlinkSync(path.join(work, 'demo-app'), link);
      expect(await resolveProject(cfg, path.join(link, 'Tools'), {})).toMatchObject({ projectId: 'Tools', source: 'card-path' });
    }

    const other = path.join(work, 'clone');
    mkdirSync(path.join(other, '.git'), { recursive: true });
    writeFileSync(path.join(other, '.git', 'config'), '[remote "origin"]\n\turl = https://github.com/owner/repo\n');
    expect(await resolveProject(cfg, other, {})).toMatchObject({ projectId: 'remote-only', source: 'git-remote' });

    // git worktree: `.git` is a file pointing to `<main>/.git/worktrees/wt1` whose `commondir` points to `../..`
    const wt = path.join(work, 'clone-wt');
    const wtGitDir = path.join(other, '.git', 'worktrees', 'wt1');
    mkdirSync(wtGitDir, { recursive: true });
    mkdirSync(wt, { recursive: true });
    writeFileSync(path.join(wt, '.git'), `gitdir: ${wtGitDir}\n`);
    writeFileSync(path.join(wtGitDir, 'commondir'), '../..\n');
    expect(await resolveProject(cfg, wt, {})).toMatchObject({ projectId: 'remote-only', source: 'git-remote' });

    // git submodule: `.git` file pointing directly to a gitdir with its own config
    const submod = path.join(work, 'submod');
    const subGitDir = path.join(work, 'modules', 'submod');
    mkdirSync(subGitDir, { recursive: true });
    mkdirSync(submod, { recursive: true });
    writeFileSync(path.join(submod, '.git'), `gitdir: ../modules/submod\n`);
    writeFileSync(path.join(subGitDir, 'config'), '[remote "origin"]\n\turl = https://github.com/owner/repo.git\n');
    expect(await resolveProject(cfg, submod, {})).toMatchObject({ projectId: 'remote-only', source: 'git-remote' });

    mkdirSync(path.join(work, '门户应用', 'sub'), { recursive: true });
    expect(await resolveProject(cfg, path.join(work, '门户应用', 'sub'), {})).toMatchObject({ projectId: 'demo-app', source: 'dir-name' });
    expect(await resolveProject(cfg, os.tmpdir(), {})).toMatchObject({ projectId: null, source: 'none' });
  });

  it('normalizes remotes', () => {
    for (const u of ['git@github.com:Owner/Repo.git', 'https://github.com/owner/repo/', 'ssh://git@github.com:22/owner/repo.git'])
      expect(normalizeRemote(u)).toBe('github.com/owner/repo');
  });
});

describe('cli', () => {
  it('remember from stdin, get --json, journal show', () => {
    const cfg = setup();
    const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/cli/main.js');
    const env = { ...process.env, AMEM_VAULT: cfg.vault, AMEM_CACHE: cfg.cache, AMEM_HOST: 'host-b', AMEM_AGENT: 'pi', AMEM_CONFIG: path.join(cfg.cache, 'none.json') };
    const run = (args: string[], input?: string) => spawnSync(process.execPath, [cli, ...args], { env, input, encoding: 'utf8' });

    const r = run(['remember', '--kind', 'lesson', '--title', 'Redis 缓存击穿', '--body', '-', '--tag', 'cache', '--json'], '先加互斥锁。\n"引号" 和 $变量 都原样保存');
    expect(r.status, r.stderr).toBe(0);
    const { id } = JSON.parse(r.stdout);
    const g = JSON.parse(run(['get', id, '--json']).stdout);
    expect(g.body).toBe('先加互斥锁。\n"引号" 和 $变量 都原样保存\n');
    expect(g.meta.source).toEqual({ agent: 'pi', host: 'host-b' });

    expect(run(['journal', 'add', '--project', 'amem', '--title', '起步', '--body', '- 做了：S3']).status).toBe(0);
    expect(run(['journal', 'show', 'amem']).stdout).toMatch(/^## \d{4}-\d{2}-\d{2} · pi · 起步 \(jnl_\w+\)\n- 做了：S3\n$/);

    const bad = run(['remember', '--kind', 'lesson', '--title', 't', '--body', 'ghp_' + 'a1B2'.repeat(9), '--json']);
    expect(bad.status).toBe(2);
    expect(JSON.parse(bad.stderr).error.code).toBe('secret');

    // --limit alias and invalid numeric validation
    expect(run(['search', '缓存击穿', '--limit', '1', '--json']).status).toBe(0);
    expect(JSON.parse(run(['search', '缓存击穿', '--limit', '1', '--json']).stdout)).toHaveLength(1);
    expect(run(['search', '缓存击穿', '-n', 'abc', '--json']).status).toBe(2);
    expect(run(['search', '缓存击穿', '--limit', '0', '--json']).status).toBe(2);

    // independent mode cannot be escaped by passing --cwd /tmp, blocks init, and honors AMEM_INDEPENDENT=1
    const indDir = path.join(cfg.vault, '..', 'ind-work');
    mkdirSync(indDir, { recursive: true });
    writeFileSync(path.join(indDir, '.amem-independent'), '');
    const esc = spawnSync(process.execPath, [cli, 'remember', '--cwd', os.tmpdir(), '--kind', 'lesson', '--title', 'escape', '--body', 'x', '--json'], { cwd: indDir, env, encoding: 'utf8' });
    expect(esc.status).toBe(2);
    expect(esc.stderr).toMatch(/independent mode/);
    const initEsc = spawnSync(process.execPath, [cli, 'init', '--vault', path.join(indDir, 'v2'), '--json'], { cwd: indDir, env, encoding: 'utf8' });
    expect(initEsc.status).toBe(2);
    expect(initEsc.stderr).toMatch(/independent mode/);
    const envInd = spawnSync(process.execPath, [cli, 'remember', '--kind', 'lesson', '--title', 'env-ind', '--body', 'x', '--json'], { env: { ...env, AMEM_INDEPENDENT: '1' }, encoding: 'utf8' });
    expect(envInd.status).toBe(2);
    expect(envInd.stderr).toMatch(/independent mode/);
  });
});
