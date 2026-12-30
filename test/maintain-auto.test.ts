import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  autoConsolidate,
  buildProviderCommand,
  extractJsonObject,
  invokeConsolidationModel,
  maybeSpawnAutoConsolidate,
  readAutoConsolidateState,
  readAutoConsolidateWarning,
  spawnWithStdin,
} from '../src/core/auto_consolidate.js';
import { brief, OVERVIEW_MAX_CHARS, OVERVIEW_MAX_LINES } from '../src/core/brief.js';
import { loadConfig, type Config } from '../src/core/config.js';
import { consolidationDue, consolidationPlan, markConsolidated, OVERVIEW_KNOWLEDGE_TRIGGER } from '../src/core/consolidate.js';
import { addJournal } from '../src/core/journal.js';
import { lint } from '../src/core/lint.js';
import { gitSnapshotVault, maintain } from '../src/core/maintain.js';
import { validate } from '../src/core/model.js';
import { get, remember, supersede, update } from '../src/core/records.js';
import { readReinforce, reinforceIds } from '../src/core/reinforce.js';
import { readRecord, resolveInVault, serialize } from '../src/core/vault.js';
import { callTool } from '../src/mcp/server.js';

function setup(extra: Partial<Config> = {}): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-auto-'));
  mkdirSync(path.join(root, 'vault'));
  mkdirSync(path.join(root, 'work', 'P'), { recursive: true });
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent: 'agy', file: null, ...extra };
}

function initGitVault(vault: string) {
  spawnSync('git', ['init'], { cwd: vault, encoding: 'utf8' });
  spawnSync('git', ['config', 'user.name', 'amem-test'], { cwd: vault, encoding: 'utf8' });
  spawnSync('git', ['config', 'user.email', 'amem@localhost'], { cwd: vault, encoding: 'utf8' });
}

describe('topic_key & scope validation', () => {
  it('auto-supersedes previous active record with the same topic_key in the same scope and inherits heat & links', async () => {
    const cfg = setup();
    const other = await remember(cfg, { kind: 'decision', title: '相关架构决定', body: '全局约束。' });
    const v1 = await remember(cfg, {
      kind: 'fact',
      title: 'Camera05 初始阈值',
      body: '下限 0.030。',
      projects: ['P'],
      verified_at: '2026-12-01',
      topic_key: 'camera05/thresholds',
      pinned: true,
      related: [other.meta.id],
    });
    await reinforceIds(cfg.cache, [v1.meta.id]);

    // writing the same topic_key in another project does NOT supersede P's record
    const otherProj = await remember(cfg, {
      kind: 'fact',
      title: 'Q 的 Camera05 阈值',
      body: '下限 0.050。',
      projects: ['Q'],
      verified_at: '2026-12-05',
      topic_key: 'camera05/thresholds',
    });
    expect(otherProj.meta.supersedes).toBeUndefined();

    // writing the same topic_key in project P auto-supersedes v1 and inherits pinned, related, and reinforce
    const v2 = await remember(cfg, {
      kind: 'fact',
      title: 'Camera05 新阈值',
      body: '下限调至 0.0345。',
      projects: ['P'],
      verified_at: '2026-12-15',
      topic_key: 'camera05/thresholds',
    });
    expect(v2.meta.supersedes).toEqual([v1.meta.id]);
    expect(v2.meta.pinned).toBe(true);
    expect(v2.meta.related?.length).toBe(1);
    const oldReloaded = await get(cfg, v1.meta.id);
    expect(oldReloaded.meta.status).toBe('superseded');
    expect(oldReloaded.meta.superseded_by).toBe(v2.meta.id);
    const rein = await readReinforce(cfg.cache);
    expect(rein[v2.meta.id]?.days.length).toBeGreaterThanOrEqual(1);

    // unstated confidence keeps the weakest predecessor's; an explicit one wins
    const guess = await remember(cfg, { kind: 'lesson', title: '推测的串口超时原因', body: '可能是线缆。', confidence: 'inferred' });
    const kept = await supersede(cfg, [guess.meta.id], { title: '串口超时原因', body: '线缆与波特率。', force: true });
    expect(kept.meta.confidence).toBe('inferred');
    expect((await supersede(cfg, [kept.meta.id], { title: '串口超时根因', body: '实测是波特率。', confidence: 'verified', force: true })).meta.confidence).toBe('verified');

    // supersede() inherits topic_key; update() can clear it with null
    const v3 = await supersede(cfg, [v2.meta.id], { title: 'Camera05 再调阈值', body: '下限 0.036。', verified_at: '2026-12-16' });
    expect(v3.meta.topic_key).toBe('camera05/thresholds');
    const cleared = await update(cfg, v3.meta.id, { topic_key: null });
    expect(cleared.meta.topic_key).toBeUndefined();
    expect((await get(cfg, v3.meta.id)).meta.topic_key).toBeUndefined();

    // journal topic_key also auto-supersedes previous active journal in the same project
    const j1 = await addJournal(cfg, 'P', '阶段 1', '- 做了：第一步', undefined, 'task/camera05');
    const j2 = await addJournal(cfg, 'P', '阶段 2', '- 做了：第二步', undefined, 'task/camera05');
    expect(j2.meta.supersedes).toEqual([j1.meta.id]);
    expect((await get(cfg, j1.meta.id)).meta.status).toBe('superseded');

    // different agents under the same project & topic_key coexist and must not trigger duplicate topic_key lint warnings
    await remember(cfg, { kind: 'lesson', title: 'Pi 参数', body: 'a', projects: ['P'], agents: ['pi'], topic_key: 'build/flags', force: true });
    await remember(cfg, { kind: 'lesson', title: 'Claude 参数', body: 'b', projects: ['P'], agents: ['claude'], topic_key: 'build/flags', force: true });
    expect((await lint(cfg)).filter((i) => i.msg.includes('duplicate active topic_key'))).toEqual([]);
  });

  it('inherits the earliest deadline for every replacement path unless explicitly cleared', async () => {
    const cfg = setup();
    const note = { kind: 'lesson' as const, title: '维护窗口', body: '临时绕过', topic_key: 'maintenance', force: true };
    await remember(cfg, { ...note, valid_until: '2099-02-01' });
    const next = await remember(cfg, note);
    expect(next.meta.valid_until).toBe('2099-02-01');
    const other = await remember(cfg, { ...note, topic_key: null, valid_until: '2099-01-01' });
    const merged = await supersede(cfg, [next.meta.id, other.meta.id], note);
    expect((await get(cfg, merged.meta.id)).meta.valid_until).toBe('2099-01-01');
    const cleared = await supersede(cfg, [merged.meta.id], { ...note, valid_until: null });
    expect((await get(cfg, cleared.meta.id)).meta.valid_until).toBeUndefined();
  });

  it('rejects live scope=global records carrying projects/platforms/hosts while permitting historical superseded ones', async () => {
    const cfg = setup();
    await expect(
      remember(cfg, { kind: 'fact', title: '混写作用域', body: '内容', scope: 'global', projects: ['P'], verified_at: '2026-12-15' }),
    ).rejects.toThrow(/scope=global cannot also set/);
    await expect(
      remember(cfg, { kind: 'fact', title: '混写平台', body: '内容', scope: 'global', platforms: ['linux'], verified_at: '2026-12-15' }),
    ).rejects.toThrow(/scope=global cannot also set/);
    expect(
      validate({
        amv: 1,
        id: 'fct_01JEX9K8M2N3P4Q5R6S7T8V9W0',
        kind: 'fact',
        title: '历史旧条',
        status: 'superseded',
        scope: 'global',
        platforms: ['linux'],
        source: { agent: 'codex', host: 'h' },
        created: '2026-12-11T10:00:00+08:00',
        verified_at: '2026-12-11',
      }),
    ).toEqual([]);
  });
});

describe('maintain & periodic triggers', () => {
  it('snapshots only the affected Markdown before and after archive, preserving unrelated staged and untracked files', async () => {
    const cfg = setup({ consolidate: { gitSnapshot: true } });
    initGitVault(cfg.vault);
    const git = (...args: string[]) => execFileSync('git', args, { cwd: cfg.vault, encoding: 'utf8' }).trim();
    for (const rel of ['rules/local.md', 'skills/name/SKILL.md', '.obsidian/app.json', '.amv.json']) {
      const file = path.join(cfg.vault, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, '{}\n', 'utf8');
    }
    git('add', '--', 'rules/local.md');
    const old = await remember(cfg, { kind: 'lesson', title: '失效 记录', body: 'old', valid_until: '2001-01-01' });
    await remember(cfg, { kind: 'lesson', title: 'unrelated', body: 'other' });
    const r = await autoConsolidate(cfg);
    expect(r.maintain.snapshot.committed, r.maintain.snapshot.skippedReason).toBe(true);
    expect(r.postSnapshot?.committed, r.postSnapshot?.skippedReason).toBe(true);
    const tree = (rev: string) => git('-c', 'core.quotePath=false', 'ls-tree', '-r', '--name-only', rev);
    expect(tree('HEAD^')).toBe(old.path);
    expect(tree('HEAD')).toBe(`_archive/${old.path}`);
    expect(git('diff', '--cached', '--name-only')).toBe('rules/local.md');

    // failed commit rolls back intent-to-add on untracked records so later snapshots still pick them up
    const fresh = await remember(cfg, { kind: 'lesson', title: 'retry snapshot', body: 'content', force: true });
    const hook = path.join(cfg.vault, '.git', 'hooks', 'pre-commit');
    mkdirSync(path.dirname(hook), { recursive: true });
    writeFileSync(hook, '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const failed = gitSnapshotVault(cfg.vault, 'should rollback', new Set([fresh.path]));
    expect(failed.committed).toBe(false);
    expect(git('status', '--porcelain=v1', '--', fresh.path)).toMatch(/^\?\? /);
    expect(git('diff', '--cached', '--name-only')).toBe('rules/local.md');
    writeFileSync(hook, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    expect(gitSnapshotVault(cfg.vault, 'retry ok', new Set([fresh.path])).committed).toBe(true);
  });

  it('cold-archives expired records and excess old journals, protects fixed entries, repairs pointers, GCs cache, and snapshots git', async () => {
    const cfg = setup({ consolidate: { keepJournals: 2, journalArchiveDays: 30, expiredArchiveDays: 14, gitSnapshot: true } });
    initGitVault(cfg.vault);
    await remember(cfg, { kind: 'project', title: 'P', body: '' });

    const oldExp = await remember(cfg, { kind: 'fact', title: '早已过期', body: '临时绕过', verified_at: '2025-10-01', valid_until: '2025-10-15' });
    const pinnedExp = await remember(cfg, { kind: 'fact', title: '置顶过期项', body: '不要自动归档', verified_at: '2025-10-01', valid_until: '2025-10-15', pinned: true, force: true });
    const graceExp = await remember(cfg, { kind: 'fact', title: '宽限期内过期项', body: '刚过期两天', verified_at: '2026-12-01', valid_until: '2026-12-13', force: true });

    // 4 journals: 2 recent kept, 1 excess recent kept, 1 excess >30d archived
    await remember(cfg, { kind: 'journal', title: '最新 1', body: '- 做了：a', projects: ['P'], created: '2026-12-14T10:00:00+08:00' });
    await remember(cfg, { kind: 'journal', title: '最新 2', body: '- 做了：b', projects: ['P'], created: '2026-12-13T10:00:00+08:00' });
    const recentExcess = await remember(cfg, { kind: 'journal', title: '较新超额', body: '- 做了：c', projects: ['P'], created: '2026-12-10T10:00:00+08:00' });
    const oldExcess = await remember(cfg, { kind: 'journal', title: '旧超额', body: '- 做了：d', projects: ['P'], created: '2026-10-01T10:00:00+08:00' });

    // break a superseded_by pointer manually to verify repair
    const a = await remember(cfg, { kind: 'lesson', title: '旧版本经验', body: '旧内容', projects: ['P'] });
    const b = await supersede(cfg, [a.meta.id], { title: '新版本经验', body: '新内容' });
    const aRec = await readRecord(cfg.vault, a.path);
    const brokenMeta = { ...aRec.meta };
    delete brokenMeta.superseded_by;
    writeFileSync(resolveInVault(cfg.vault, a.path), serialize(brokenMeta, aRec.body));

    // seed dead reinforce id
    await reinforceIds(cfg.cache, ['les_DEAD00000000000000000000', b.meta.id]);

    const nowMs = Date.parse('2026-12-15T12:00:00+08:00');
    const dry = await maintain(cfg, { dryRun: true, nowMs });
    expect(dry.archivedExpired.map((x) => x.id)).toEqual([oldExp.meta.id]);
    expect(dry.archivedJournals.map((x) => x.id)).toEqual([oldExcess.meta.id]);
    expect(dry.repairedPointers).toEqual([{ id: a.meta.id, supersededBy: b.meta.id }]);
    expect(dry.prunedReinforce).toBe(1);
    expect(existsSync(resolveInVault(cfg.vault, oldExp.path))).toBe(true);

    const res = await maintain(cfg, { nowMs });
    expect(res.snapshot.committed).toBe(true);
    expect(res.archivedExpired.map((x) => x.id)).toEqual([oldExp.meta.id]);
    expect(res.archivedJournals.map((x) => x.id)).toEqual([oldExcess.meta.id]);
    expect(res.repairedPointers).toEqual([{ id: a.meta.id, supersededBy: b.meta.id }]);
    expect(res.prunedReinforce).toBe(1);
    expect(existsSync(resolveInVault(cfg.vault, `_archive/${oldExp.path}`))).toBe(true);
    expect(existsSync(resolveInVault(cfg.vault, pinnedExp.path))).toBe(true);
    expect(existsSync(resolveInVault(cfg.vault, graceExp.path))).toBe(true);
    expect(existsSync(resolveInVault(cfg.vault, recentExcess.path))).toBe(true);
    expect((await get(cfg, a.meta.id)).meta.superseded_by).toBe(b.meta.id);
    expect((await readReinforce(cfg.cache))['les_DEAD00000000000000000000']).toBeUndefined();
    expect((await lint(cfg)).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('triggers consolidationDue only on actionable conditions and never spins on stale facts, grace-period expiry, or recent journals', async () => {
    const cfg = setup({ consolidate: { intervalDays: 7, keepJournals: 2, journalArchiveDays: 30, expiredArchiveDays: 14 } });
    await remember(cfg, { kind: 'project', title: 'P', body: '' });
    const nowMs = Date.now();
    const ymdAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString().slice(0, 10);
    const isoAgo = (days: number) => new Date(nowMs - days * 86_400_000).toISOString();
    // non-actionable items that maintain()/autoConsolidate cannot clear:
    // 1) stale >90d fact, 2) pinned expired record, 3) grace-period expired record, 4) recent (<30d) journals, 5) fixed long prefs > 2700 chars
    await remember(cfg, { kind: 'fact', title: '陈旧事实', body: '超过90天未复核。', projects: ['P'], verified_at: '2025-01-01', created: '2025-01-01T10:00:00+08:00' });
    await remember(cfg, { kind: 'fact', title: '置顶过期', body: '不归档', verified_at: '2025-10-01', valid_until: '2025-10-15', pinned: true, created: '2025-10-01T10:00:00+08:00' });
    await remember(cfg, { kind: 'fact', title: '宽限期内过期', body: '刚过期', verified_at: ymdAgo(15), valid_until: ymdAgo(2), created: isoAgo(15) });
    for (let i = 0; i < 16; i++) {
      await remember(cfg, { kind: 'journal', title: `近期进展 ${i}`, body: `- 做了：${i}`, projects: ['P'], created: isoAgo(1) });
    }
    for (let i = 0; i < 15; i++) {
      await remember(cfg, {
        kind: 'preference',
        title: `固定偏好 ${i}`,
        body: `这是第 ${i} 条固定全局偏好，总字符数超过两千七百但不可被自动压缩。`.repeat(5),
        byHuman: true,
        force: true,
        created: isoAgo(14),
      });
    }
    await markConsolidated(cfg);

    const steady = await consolidationDue(cfg, undefined, nowMs);
    expect(steady.due).toBe(false);

    // adding one archivable expired record (past 14d grace) makes due=true; maintain clears it without invoking any model
    const pastGrace = await remember(cfg, {
      kind: 'fact',
      title: '过宽限期项',
      body: '可冷归档',
      verified_at: '2025-10-01',
      valid_until: '2025-10-15',
      created: '2025-10-01T10:00:00+08:00',
      force: true,
    });
    expect((await consolidationDue(cfg, undefined, nowMs)).due).toBe(true);
    let modelCalled = false;
    const maintRes = await autoConsolidate(cfg, {
      gitSnapshot: false,
      invoke: async () => {
        modelCalled = true;
        return '{"actions":[]}';
      },
    });
    expect(modelCalled).toBe(false);
    expect(maintRes.status).toBe('maintained_only');
    expect(maintRes.maintain.archivedExpired.map((x) => x.id)).toEqual([pastGrace.meta.id]);
    expect((await consolidationDue(cfg, undefined, nowMs)).due).toBe(false);

    // elapsed intervalDays with a new record still triggers due=true
    await new Promise((r) => setTimeout(r, 1100));
    await remember(cfg, { kind: 'lesson', title: '新记录', body: '内容', projects: ['P'] });
    const before = await consolidationDue(cfg, undefined, Date.now() + 2 * 86_400_000);
    expect(before.due).toBe(false);
    const after8d = await consolidationDue(cfg, undefined, Date.now() + 8 * 86_400_000);
    expect(after8d.due).toBe(true);
    expect(after8d.reasons.join(' ')).toMatch(/8 天/);
  });
});

describe('autoConsolidate with custom model', () => {
  it('rejects kind promotion, unequal reach and stale writes even for changes without an updated timestamp', async () => {
    const cfg = setup();
    const add = async (title: string, projects?: string[], agents?: string[]) =>
      (await remember(cfg, { kind: 'lesson', title, body: 'same', projects, agents, force: true })).meta.id;
    const [a, b, p, q, scoped] = [await add('a'), await add('b'), await add('p', ['P']), await add('q', ['Q']), await add('scoped', ['P'], ['pi'])];
    const pref = await remember(cfg, { kind: 'preference', title: 'Long', body: 'why '.repeat(55) });
    const merge = (x: string, y: string, kind = 'lesson') => ({ op: 'merge', old_ids: [x, y], kind, title: 'bad', body: 'bad' });
    const res = await autoConsolidate(cfg, { force: true, invoke: async () => {
      await update(cfg, b, { related: [p] });
      await update(cfg, q, { pinned: true });
      await update(cfg, pref.meta.id, { body: 'human text' }, { byHuman: true });
      return JSON.stringify({ actions: [merge(a, b, 'preference'), merge(a, p), merge(p, q), merge(p, scoped), merge(a, b),
        { op: 'link', id: q, related: [a] }, { op: 'shorten_preference', id: pref.meta.id, first_paragraph: 'bad' }] });
    } });
    expect(res.applied).toEqual([]);
    expect(res.skipped.filter((s) => s.reason.includes('kind and reach'))).toHaveLength(4);
    expect(res.skipped.filter((s) => s.reason.includes('changed'))).toHaveLength(3);
    expect((await get(cfg, pref.meta.id)).body.trim()).toBe('human text');
    expect(new Set((await consolidationPlan(cfg)).items.map((i) => i.id))).toEqual(new Set([b, q, pref.meta.id]));
  });

  it('sends every batch, scopes authority by batch and carries concurrent arrivals across the second boundary', async () => {
    const cfg = setup();
    const expected = [];
    for (let i = 0; i < 27; i++) expected.push((await remember(cfg, { kind: 'lesson', title: `item ${i}`, body: 'batch', force: true })).meta.id);
    let late = '';
    const sent: string[][] = [];
    const result = await autoConsolidate(cfg, { invoke: async ({ user }) => {
      const { new_items } = JSON.parse(user);
      sent.push(new_items.map((r: any) => r.id));
      if (sent.length === 1) late = (await remember(cfg, { kind: 'decision', title: 'late', body: 'new' })).meta.id;
      return JSON.stringify({ actions: sent.length === 1 ? [] : [{ op: 'link', id: sent[0][12], related: [sent[0][13]] }] });
    } });
    expect(sent.map((batch) => batch.length)).toEqual([25, 2]);
    expect(sent.flat().sort()).toEqual(expected.sort());
    expect(result.applied).toEqual([]);
    expect(result.skipped[0].reason).toMatch(/not in plan/);
    const sameSecond = await remember(cfg, { kind: 'lesson', title: 'tie', body: 'new', created: result.consolidatedAt, force: true });
    expect(new Set((await consolidationPlan(cfg)).items.map((i) => i.id))).toEqual(new Set([late, sameSecond.meta.id]));
    expect((await consolidationDue(cfg)).added).toBe(2);
  });

  it('batches long preferences and cannot replace an overview pinned while the model was running', async () => {
    const cfg = setup();
    const card = await remember(cfg, { kind: 'project', title: 'P', body: 'draft', created: '2026-01-01T00:00:00Z' });
    for (let i = 0; i < OVERVIEW_KNOWLEDGE_TRIGGER; i++) {
      await remember(cfg, { kind: 'preference', projects: ['P'], title: `pref ${i}`, body: 'text '.repeat(40), force: true });
    }
    const covered = new Set<string>();
    const res = await autoConsolidate(cfg, { invoke: async ({ user }) => {
      const { long_preferences, stale_overviews } = JSON.parse(user);
      for (const p of long_preferences) covered.add(p.id);
      if (!stale_overviews.length) return '{"actions":[]}';
      await update(cfg, card.meta.id, { body: 'pinned by owner', pinned: true });
      return JSON.stringify({ actions: [{ op: 'update_overview', project: 'P', overview: 'stale text' }] });
    } });
    expect(covered.size).toBe(OVERVIEW_KNOWLEDGE_TRIGGER);
    expect(res.applied).toEqual([]);
    expect(res.skipped[0].reason).toContain('changed');
    expect((await get(cfg, card.meta.id)).body.trim()).toBe('pinned by owner');
  });

  it('applies same-run multi-link chains without self-conflict, preserves low confidence, and skips unactionable batches', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: 'alpha one', body: 'alpha body', confidence: 'unverified', force: true });
    const b = await remember(cfg, { kind: 'lesson', title: 'alpha two', body: 'alpha body two', force: true });
    const c = await remember(cfg, { kind: 'lesson', title: 'alpha three', body: 'alpha body three', force: true });
    const p = await remember(cfg, { kind: 'preference', title: 'inferred pref', body: 'rule '.repeat(45), confidence: 'inferred', force: true });
    const res = await autoConsolidate(cfg, {
      force: true,
      gitSnapshot: false,
      invoke: async () => JSON.stringify({
        actions: [
          { op: 'link', id: a.meta.id, related: [b.meta.id] },
          { op: 'link', id: a.meta.id, related: [c.meta.id] },
          { op: 'link', id: b.meta.id, related: [a.meta.id] },
          { op: 'link', id: c.meta.id, related: [a.meta.id] },
          { op: 'shorten_preference', id: p.meta.id, first_paragraph: 'short inferred rule' },
        ],
      }),
    });
    expect(res.skipped).toEqual([]);
    expect(res.applied.map((x) => x.op)).toEqual(['link', 'link', 'link', 'shorten_preference']);
    expect((await get(cfg, a.meta.id)).meta.related).toHaveLength(2);
    expect((await get(cfg, b.meta.id)).meta.related).toHaveLength(1);
    expect((await get(cfg, c.meta.id)).meta.related).toHaveLength(1);
    const shortId = res.applied.find((x) => x.op === 'shorten_preference')!.resultId!;
    expect((await get(cfg, shortId)).meta.confidence).toBe('inferred');

    // merge preserves unverified confidence; fixed-only batch invokes no model
    const mergeCfg = setup();
    const u1 = await remember(mergeCfg, { kind: 'lesson', title: 'unverified one', body: 'shared body', confidence: 'unverified', force: true });
    const u2 = await remember(mergeCfg, { kind: 'lesson', title: 'unverified two', body: 'shared body', force: true });
    const mRes = await autoConsolidate(mergeCfg, {
      force: true,
      gitSnapshot: false,
      invoke: async () => JSON.stringify({
        actions: [{ op: 'merge', old_ids: [u1.meta.id, u2.meta.id], kind: 'lesson', title: 'merged', body: 'merged body' }],
      }),
    });
    expect((await get(mergeCfg, mRes.applied[0].resultId!)).meta.confidence).toBe('unverified');

    const fixedCfg = setup();
    await remember(fixedCfg, { kind: 'lesson', title: 'fixed one', body: 'same words', pinned: true, force: true });
    await remember(fixedCfg, { kind: 'lesson', title: 'fixed two', body: 'same words', pinned: true, force: true });
    let calls = 0;
    const fixedRes = await autoConsolidate(fixedCfg, { force: true, gitSnapshot: false, invoke: async () => { calls++; return '{"actions":[]}'; } });
    expect(calls).toBe(0);
    expect(fixedRes.status).toBe('maintained_only');
  });

  it('splits by character budget without marking anything done when a later model batch fails', async () => {
    const cfg = setup();
    for (let i = 0; i < 12; i++) await remember(cfg, { kind: 'lesson', title: `big ${i}`, body: 'z'.repeat(7200), force: true });
    let calls = 0;
    await expect(autoConsolidate(cfg, { force: true, invoke: async ({ user }) => {
      expect(user.length).toBeLessThanOrEqual(80_000);
      const ids = JSON.parse(user).new_items.map((r: any) => r.id);
      return ++calls === 1 ? JSON.stringify({ actions: [{ op: 'merge', old_ids: ids.slice(0, 2), title: 'merge', body: 'text' }] }) : 'broken';
    } })).rejects.toThrow(/valid JSON/);
    expect(await consolidationDue(cfg)).toMatchObject({ added: 12, since: null });
  });

  it('passes full untruncated bodies, preserves preference tail paragraphs, blocks archive/out-of-plan/pinned-card edits, and updates eligible overviews', async () => {
    const cfg = setup({ consolidate: { provider: 'pi', model: 'custom/fast-model', gitSnapshot: true } });
    initGitVault(cfg.vault);
    const cwd = path.join(cfg.vault, '..', 'work', 'P');
    await remember(cfg, { kind: 'project', title: 'P', body: '', extra: { paths: { 'host-a': cwd } } });
    await remember(cfg, { kind: 'project', title: 'PinnedProj', body: '人工精修置顶概览，不可覆盖。', pinned: true });

    // seed an older record before consolidated_at with disjoint vocabulary so it is outside plan.items and neighbors
    const unrelatedOld = await remember(cfg, { kind: 'decision', title: '蓝牙串口心跳包策略', body: '每隔十秒发送一次心跳帧以维持链路活跃。', force: true });
    // seed enough project records for both P and PinnedProj to cross OVERVIEW_KNOWLEDGE_TRIGGER
    for (let i = 0; i < OVERVIEW_KNOWLEDGE_TRIGGER; i++) {
      await remember(cfg, { kind: 'lesson', title: `项目 P 知识 ${i}`, body: `细节 ${i}`, projects: ['P'], force: true });
      await remember(cfg, { kind: 'lesson', title: `置顶项目知识 ${i}`, body: `细节 ${i}`, projects: ['PinnedProj'], force: true });
    }
    // private and expired records in P must not leak into overview sample_titles
    await remember(cfg, { kind: 'fact', title: 'SECRET_PRIVATE_TITLE_DO_NOT_LEAK', body: '私密记录', projects: ['P'], verified_at: '2026-12-10', private: true, force: true });
    await remember(cfg, { kind: 'fact', title: 'EXPIRED_TITLE_DO_NOT_LEAK', body: '已过期', projects: ['P'], verified_at: '2025-01-01', valid_until: '2025-02-01', force: true });
    await markConsolidated(cfg);
    await new Promise((r) => setTimeout(r, 1100));

    const longBody1 = `${'构建前必须检查编译模式与原生动态库架构匹配。'.repeat(20)}\n\n**Why:** 避免 Debug 产物遗漏优化。\n**证据:** TAIL_MARKER_D1_0.0345`;
    const longBody2 = `${'上线验收严禁使用 Debug 构建产物，需使用 Release。'.repeat(20)}\n\n**证据:** TAIL_MARKER_D2_RELEASE`;
    const d1 = await remember(cfg, { kind: 'lesson', title: '构建需要 Release 模式', body: longBody1, projects: ['P'], force: true });
    const d2 = await remember(cfg, { kind: 'lesson', title: 'Release 构建注意事项', body: longBody2, projects: ['P'], force: true });
    const fixedPref = await remember(cfg, {
      kind: 'preference',
      title: '人工锁定偏好',
      body: '这是一个非常长的人工批准偏好，用来验证自动整理绝不会私自改写锁定条目。'.repeat(6),
      byHuman: true,
    });
    const flexPref = await remember(cfg, {
      kind: 'preference',
      title: '可压缩偏好',
      body:
        '第一段很长用于测试自动压短功能是否能够通过 supersede 生成更简洁的一句话偏好同时保留原始版本以便追溯，这里多加一些文字让第一段长度超过一百五十个字符触发长偏好检查条件。'.repeat(2) +
        '\n\n**Why:** 保留第二段详细原因与边界说明，避免压缩首段时静默丢内容。\n\n**证据:** PREF_TAIL_EVIDENCE_KEEP',
    });

    const plan = await consolidationPlan(cfg);
    expect(plan.longPreferences.some((p) => p.id === fixedPref.meta.id && p.fixed)).toBe(true);
    expect(plan.staleOverviews.map((o) => o.project)).toEqual(['P']);

    let capturedUserPrompt = '';
    const res = await autoConsolidate(cfg, {
      force: true,
      invoke: async ({ user }) => {
        capturedUserPrompt = user;
        return (
          '```json\n' +
          JSON.stringify({
            summary: 'merged duplicate release lessons, shortened preference first paragraph, and refreshed P overview',
            actions: [
              { op: 'merge', old_ids: [d1.meta.id, d2.meta.id], kind: 'lesson', title: '统一 Release 构建约束', body: '上线与验收均使用 Release 构建。\n\n**证据:** TAIL_MARKER_D1_0.0345 / TAIL_MARKER_D2_RELEASE', topic_key: 'build/release' },
              { op: 'merge', old_ids: [d1.meta.id, unrelatedOld.meta.id], kind: 'lesson', title: '越界合并', body: '不应允许合并未纳入计划的旧记录。' },
              { op: 'link', id: d1.meta.id, related: [unrelatedOld.meta.id] },
              { op: 'archive', id: unrelatedOld.meta.id, reason: 'model trying to archive arbitrary record' },
              { op: 'shorten_preference', id: fixedPref.meta.id, first_paragraph: '试图改写锁定偏好' },
              { op: 'shorten_preference', id: flexPref.meta.id, first_paragraph: '保持偏好首段简短明确。' },
              { op: 'update_overview', project: 'PinnedProj', overview: '试图覆盖置顶项目卡片' },
              { op: 'update_overview', project: 'P', overview: '- 主入口为 Release 构建。\n- 禁止 Debug 产物上线。' },
            ],
          }) +
          '\n```'
        );
      },
    });

    // full bodies (>360 / >500 chars) were passed verbatim without truncation; private/expired titles were excluded
    expect(capturedUserPrompt).toContain('TAIL_MARKER_D1_0.0345');
    expect(capturedUserPrompt).toContain('TAIL_MARKER_D2_RELEASE');
    expect(capturedUserPrompt).toContain('PREF_TAIL_EVIDENCE_KEEP');
    expect(capturedUserPrompt).not.toContain(unrelatedOld.meta.id);
    expect(capturedUserPrompt).not.toContain('SECRET_PRIVATE_TITLE_DO_NOT_LEAK');
    expect(capturedUserPrompt).not.toContain('EXPIRED_TITLE_DO_NOT_LEAK');

    expect(res.status).toBe('ok');
    expect(res.preSnapshot?.committed, res.preSnapshot?.skippedReason).toBe(true);
    expect(res.postSnapshot?.committed, res.postSnapshot?.skippedReason).toBe(true);
    expect(res.applied.map((a) => a.op)).toEqual(['merge', 'shorten_preference', 'update_overview']);
    expect(res.skipped.some((s) => s.op === 'archive' && s.target === unrelatedOld.meta.id && /unsupported/.test(s.reason))).toBe(true);
    expect(res.skipped.some((s) => s.op === 'merge' && s.target.includes(unrelatedOld.meta.id) && /not in eligible/.test(s.reason))).toBe(true);
    expect(res.skipped.some((s) => s.op === 'link' && s.target === d1.meta.id && /not in plan/.test(s.reason))).toBe(true);
    expect(res.skipped.some((s) => s.target === fixedPref.meta.id && /fixed/.test(s.reason))).toBe(true);
    expect(res.skipped.some((s) => s.op === 'update_overview' && s.target === 'PinnedProj')).toBe(true);

    expect((await get(cfg, d1.meta.id)).meta.status).toBe('superseded');
    expect((await get(cfg, d2.meta.id)).meta.status).toBe('superseded');
    expect((await get(cfg, unrelatedOld.meta.id)).meta.status).toBe('active');
    expect((await get(cfg, fixedPref.meta.id)).meta.status).toBe('active');
    expect((await get(cfg, 'prj_PinnedProj')).body.trim()).toBe('人工精修置顶概览，不可覆盖。');
    expect((await get(cfg, 'prj_P')).body).toContain('主入口为 Release 构建');

    // shortened preference replaced ONLY paragraph 1 and kept paragraphs 2-3 verbatim
    const shortenedId = res.applied.find((a) => a.op === 'shorten_preference')?.resultId!;
    const shortened = await get(cfg, shortenedId);
    expect(shortened.body.startsWith('保持偏好首段简短明确。')).toBe(true);
    expect(shortened.body).toContain('**Why:** 保留第二段详细原因与边界说明');
    expect(shortened.body).toContain('PREF_TAIL_EVIDENCE_KEEP');
    expect(readAutoConsolidateState(cfg.cache)?.status).toBe('ok');

    // foreground brief suppresses consolidation nag when auto-bg provider is enabled, and honors afterCompact hint
    const b = await brief(cfg, { agent: 'agy', cwd, env: {}, afterCompact: true });
    expect(b.text).not.toContain('记忆待整合');
    expect(b.text).toContain('刚完成上下文压缩');
  });

  it('atomically claims one background launch and respects suppression and cooldown', async () => {
    const cfg = setup({ consolidate: { provider: 'pi' } });
    const entry = path.join(cfg.vault, 'noop.cjs');
    writeFileSync(entry, 'process.exit(0);', 'utf8');
    const due = { ...await consolidationDue(cfg), due: true };
    expect(await maybeSpawnAutoConsolidate(cfg, entry, due, { AMEM_SKIP_AUTO_CONSOLIDATE: '1' })).toBe(false);
    const launch = () => maybeSpawnAutoConsolidate(cfg, entry, due, { ...process.env, AMEM_SKIP_AUTO_CONSOLIDATE: '0' });
    expect((await Promise.all([launch(), launch(), launch()])).filter(Boolean)).toHaveLength(1);
    expect(await launch()).toBe(false);
  });

  it('disables MCP/extensions on headless CLI runners and handles child stdin EPIPE cleanly', async () => {
    const piLinux = buildProviderCommand({ provider: 'pi', model: 'magpie/auto/deepseek-flash' }, { platform: 'linux' });
    expect(piLinux.bin).toBe('pi');
    expect(piLinux.args).toEqual(
      expect.arrayContaining([
        '--no-session',
        '--no-tools',
        '--no-mcp',
        '--no-extensions',
        '--no-skills',
        '--no-prompt-templates',
        '--no-themes',
        '--no-context-files',
        '--no-approve',
        '-p',
        '--model',
        'magpie/auto/deepseek-flash',
      ]),
    );
    const piWin = buildProviderCommand({ provider: 'pi', model: 'magpie/auto/deepseek-flash' }, { platform: 'win32' });
    expect(piWin.bin).toBe('cmd.exe');
    expect(piWin.args.slice(0, 3)).toEqual(['/d', '/c', 'pi']);
    expect(piWin.args).toContain('--no-mcp');
    expect(piWin.args).toContain('--no-extensions');

    const claudeLinux = buildProviderCommand(
      { provider: 'claude', model: 'haiku' },
      { platform: 'linux', emptyMcpPath: '/tmp/empty-mcp.json' },
    );
    expect(claudeLinux.bin).toBe('claude');
    expect(claudeLinux.args).toEqual(
      expect.arrayContaining([
        '-p',
        '--tools',
        '',
        '--strict-mcp-config',
        '--mcp-config',
        '/tmp/empty-mcp.json',
        '--disallowedTools',
        'mcp__*',
        '--no-session-persistence',
        '--disable-slash-commands',
        '--model',
        'haiku',
      ]),
    );

    // buildProviderCommand is pure for claude (requires explicit emptyMcpPath rather than writing /tmp)
    expect(() => buildProviderCommand({ provider: 'claude', model: 'haiku' }, { platform: 'linux' })).toThrow(/emptyMcpPath/);

    // child exiting immediately before reading a large stdin payload triggers EPIPE: must reject cleanly with exit code + stderr
    await expect(
      invokeConsolidationModel(
        {
          provider: 'command',
          command: [process.execPath, '-e', 'process.stderr.write("early-exit-reason\\n"); process.exit(2);'],
          timeoutSec: 15,
        },
        'sys',
        'x'.repeat(256 * 1024),
      ),
    ).rejects.toThrow(/exited 2: early-exit-reason/);
  });

  it('done=true archives what made consolidation due, so the next session is not asked again', async () => {
    const cfg = setup({ consolidate: { keepJournals: 1, gitSnapshot: false } }); // no provider: the agent consolidates in session
    for (const day of ['01', '02']) await remember(cfg, { kind: 'journal', title: `旧进展 ${day}`, body: '- 做了：略', projects: ['P'], created: `2001-01-${day}T12:00:00+08:00` });
    await markConsolidated(cfg);
    expect((await consolidationDue(cfg)).due).toBe(true);
    await callTool(cfg, 'amem_consolidate', { done: true });
    expect(await consolidationDue(cfg)).toMatchObject({ due: false, reasons: [] });
  });

  it('stops the model itself on timeout, not only the cmd.exe wrapper it runs under on Windows', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'amem-kill-'));
    const script = path.join(dir, 'model.js'), pidFile = path.join(dir, 'pid');
    writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, 20000);`);
    const [bin, args] = process.platform === 'win32' ? ['cmd.exe', ['/d', '/c', 'node', script]] : [process.execPath, [script]];
    await expect(spawnWithStdin(bin as string, args as string[], 'x', 3000, process.env)).rejects.toThrow(/timed out/);
    const pid = Number(readFileSync(pidFile, 'utf8'));
    await vi.waitFor(() => expect(() => process.kill(pid, 0)).toThrow(), { timeout: 4000 });
  }, 15_000);

  it('records failure state fail-open and surfaces warning in brief; config loads consolidate env overrides and rejects unsafe agy provider', async () => {
    const cfg = setup({ consolidate: { provider: 'openai', model: 'gpt-4o-mini', gitSnapshot: false } });
    await remember(cfg, { kind: 'lesson', title: '触发项 A', body: '内容 A', force: true });
    await remember(cfg, { kind: 'lesson', title: '触发项 B', body: '内容 B', force: true });
    await expect(
      autoConsolidate(cfg, {
        force: true,
        invoke: async () => 'not valid json at all',
      }),
    ).rejects.toThrow(/valid JSON/);
    const warn = readAutoConsolidateWarning(cfg);
    expect(warn).toContain('上次静默整理失败');
    expect(warn).toContain('openai/gpt-4o-mini');
    expect(extractJsonObject('prefix {"actions":[],"summary":"ok"} suffix').summary).toBe('ok');

    const tmpCfg = path.join(cfg.vault, '..', 'isolated-config.json');
    writeFileSync(tmpCfg, JSON.stringify({ vault: cfg.vault, cache: cfg.cache }));
    const envCfg = loadConfig({}, {
      AMEM_CONFIG: tmpCfg,
      AMEM_CONSOLIDATE_PROVIDER: 'pi',
      AMEM_CONSOLIDATE_MODEL: 'custom/fast-model',
      AMEM_CONSOLIDATE_AUTO: 'false',
    });
    expect(envCfg.consolidate).toEqual({ provider: 'pi', model: 'custom/fast-model', auto: false });
    expect(() =>
      loadConfig({}, {
        AMEM_CONFIG: tmpCfg,
        AMEM_CONSOLIDATE_PROVIDER: 'agy',
      }),
    ).toThrow(/bad consolidate\.provider/);
  });

  it('guards dryRun parity, valid_until preservation, lonely-item skip, early provider validation, prefNeedsPass cycle, and >8000-char body exclusion', async () => {
    // 1) dryRun matches real run: expired-only due + 2 normal new items does NOT invoke model; invalid --provider fails before maintain()
    const cfgDry = setup({ consolidate: { expiredArchiveDays: 14, gitSnapshot: false } });
    const exp = await remember(cfgDry, {
      kind: 'fact',
      title: '过宽限期临时项',
      body: '应当仅靠 maintain 归档',
      verified_at: '2025-10-01',
      valid_until: '2025-10-15',
      created: '2025-10-01T10:00:00+08:00',
    });
    await markConsolidated(cfgDry);
    await new Promise((r) => setTimeout(r, 1100));
    await remember(cfgDry, { kind: 'lesson', title: '普通新记录 1', body: '内容 1', force: true });
    await remember(cfgDry, { kind: 'lesson', title: '普通新记录 2', body: '内容 2', force: true });

    await expect(
      autoConsolidate(cfgDry, { provider: 'agy' as unknown as 'pi', gitSnapshot: false }),
    ).rejects.toThrow(/unsupported consolidate\.provider/);
    // vault and state untouched when provider validation fails early
    expect(existsSync(resolveInVault(cfgDry.vault, exp.path))).toBe(true);
    expect(readAutoConsolidateState(cfgDry.cache)).toBeNull();

    let dryModelCalled = false;
    const dryRes = await autoConsolidate(cfgDry, {
      dryRun: true,
      gitSnapshot: false,
      invoke: async () => {
        dryModelCalled = true;
        return '{"actions":[]}';
      },
    });
    expect(dryModelCalled).toBe(false);
    expect(dryRes.status).toBe('dry_run');
    expect(dryRes.maintain.archivedExpired.map((x) => x.id)).toEqual([exp.meta.id]);

    // 2) lonely single record with no neighbors skips invoking model
    const cfgOne = setup({ consolidate: { provider: 'pi', gitSnapshot: false } });
    await remember(cfgOne, { kind: 'lesson', title: '孤立单条记录', body: '无近邻' });
    let lonelyCalled = false;
    const lonelyRes = await autoConsolidate(cfgOne, {
      force: true,
      invoke: async () => {
        lonelyCalled = true;
        return '{"actions":[]}';
      },
    });
    expect(lonelyCalled).toBe(false);
    expect(lonelyRes.status).toBe('maintained_only');

    // 3) valid_until preserved on shorten_preference and temp+temp merge; mixed temp+permanent merge rejected; >8000-char body skipped whole
    const cfgVal = setup({ consolidate: { provider: 'pi', gitSnapshot: false } });
    const tempPref = await remember(cfgVal, {
      kind: 'preference',
      title: '临时暂停策略',
      body: `${'近期暂停向某下游派发自动任务并在下个月中旬前保持冻结状态以便人工核对历史流水并确认回放稳定性不会受并发写入干扰。'.repeat(3)}\n\n**Why:** 临时冻结窗口。`,
      valid_until: '2027-01-15',
      force: true,
    });
    const t1 = await remember(cfgVal, { kind: 'fact', title: '临时开关甲', body: '临时开关一关闭。', verified_at: '2026-12-10', valid_until: '2027-02-01', force: true });
    const t2 = await remember(cfgVal, { kind: 'fact', title: '临时开关乙', body: '临时开关二关闭。', verified_at: '2026-12-11', valid_until: '2027-01-20', force: true });
    const perm = await remember(cfgVal, { kind: 'fact', title: '永久开关规范', body: '永久开关规则。', verified_at: '2026-12-11', force: true });
    const huge = await remember(cfgVal, { kind: 'lesson', title: '超大记录', body: `HUGE_HEAD\n${'长正文段落。'.repeat(1500)}\nHUGE_TAIL_MARKER`, force: true });

    let valPrompt = '';
    const valRes = await autoConsolidate(cfgVal, {
      force: true,
      invoke: async ({ user }) => {
        valPrompt = user;
        return JSON.stringify({
          summary: 'test valid_until and huge body guard',
          actions: [
            { op: 'shorten_preference', id: tempPref.meta.id, first_paragraph: '下月中旬前暂停下游派发。' },
            { op: 'merge', old_ids: [t1.meta.id, t2.meta.id], kind: 'fact', title: '合并临时开关', body: '合并后临时开关。' },
            { op: 'merge', old_ids: [t1.meta.id, perm.meta.id], kind: 'fact', title: '混合临时与永久', body: '应被拒绝。' },
            { op: 'merge', old_ids: [huge.meta.id, perm.meta.id], kind: 'lesson', title: '合并超大记录', body: '应被拒绝。' },
          ],
        });
      },
    });
    expect(valPrompt).not.toContain('HUGE_TAIL_MARKER');
    expect(valPrompt).not.toContain(huge.meta.id);
    const shortTempId = valRes.applied.find((a) => a.op === 'shorten_preference')?.resultId!;
    expect((await get(cfgVal, shortTempId)).meta.valid_until).toBe('2027-01-15');
    const mergedTempId = valRes.applied.find((a) => a.op === 'merge' && a.target.includes(t2.meta.id))?.resultId!;
    expect((await get(cfgVal, mergedTempId)).meta.valid_until).toBe('2027-01-20');
    expect(valRes.skipped.some((s) => s.op === 'merge' && s.target.includes(perm.meta.id) && s.target.includes(t1.meta.id) && /valid_until/.test(s.reason))).toBe(true);
    expect(valRes.skipped.some((s) => s.op === 'merge' && s.target.includes(huge.meta.id) && /not in eligible/.test(s.reason))).toBe(true);

    // 4) prefNeedsPass triggers on non-fixed long global prefs > 2700 chars, clears after markConsolidated, and re-triggers when a new one is added
    const cfgPref = setup({ consolidate: { intervalDays: 7 } });
    for (let i = 0; i < 15; i++) {
      await remember(cfgPref, {
        kind: 'preference',
        title: `可压偏好 ${i}`,
        body: `这是第 ${i} 条可压全局偏好正文，超过一百五十字符用于测试全局偏好超两千七百字后的触发与消解闭环，避免每六小时反复空转。`.repeat(3),
        force: true,
      });
    }
    expect((await consolidationDue(cfgPref)).due).toBe(true);
    await markConsolidated(cfgPref);
    expect((await consolidationDue(cfgPref)).due).toBe(false);
    await new Promise((r) => setTimeout(r, 1100));
    await remember(cfgPref, {
      kind: 'preference',
      title: '新增可压偏好',
      body: '新增长偏好首段同样超过一百五十字符，用于确认新增可压短偏好后会再次触发全局偏好整理检查而不是被永久静音。'.repeat(3),
      force: true,
    });
    expect((await consolidationDue(cfgPref)).due).toBe(true);
  });

  it('prunes superseded and archived keys from reinforce.json while retaining active and proposed records (M6)', async () => {
    const cfg = setup({ consolidate: { gitSnapshot: false } });
    const oldRec = await remember(cfg, { kind: 'lesson', title: '旧经验', body: '旧内容' });
    await reinforceIds(cfg.cache, [oldRec.meta.id]);
    const newRec = await supersede(cfg, [oldRec.meta.id], { title: '新经验', body: '新内容', force: true });
    const propRec = await remember(cfg, { kind: 'lesson', title: '待审经验', body: '待审内容', status: 'proposed', force: true });
    await reinforceIds(cfg.cache, [propRec.meta.id, 'les_MISSING000000000000000']);

    // before maintain: superseded oldRec is still in reinforce.json, and newRec inherited its days
    const before = await readReinforce(cfg.cache);
    expect(before[oldRec.meta.id]).toBeDefined();
    expect(before[newRec.meta.id]?.days.length).toBeGreaterThanOrEqual(1);

    const dry = await maintain(cfg, { dryRun: true });
    expect(dry.prunedReinforce).toBe(2); // oldRec (superseded) + les_MISSING
    const res = await maintain(cfg);
    expect(res.prunedReinforce).toBe(2);
    const after = await readReinforce(cfg.cache);
    expect(after[oldRec.meta.id]).toBeUndefined();
    expect(after['les_MISSING000000000000000']).toBeUndefined();
    expect(after[newRec.meta.id]?.days.length).toBeGreaterThanOrEqual(1);
    expect(after[propRec.meta.id]?.days.length).toBeGreaterThanOrEqual(1);
  });

  it('clamps autoConsolidate overviews to brief limits (8 lines / 400 chars) and keeps recentJournals out of background prompts (M5 & M8)', async () => {
    const cfg = setup({ consolidate: { provider: 'pi', model: 'fast', gitSnapshot: false } });
    await remember(cfg, { kind: 'project', title: 'P', body: '' });
    for (let i = 0; i < OVERVIEW_KNOWLEDGE_TRIGGER; i++) {
      await remember(cfg, { kind: 'lesson', title: `项目知识 ${i}`, body: `详情 ${i}`, projects: ['P'], force: true });
    }
    await addJournal(cfg, 'P', 'UNIQUE_JOURNAL_SHOULD_NOT_ENTER_BG_PROMPT', '- 做了：阶段一');

    let capturedSystem = '';
    let capturedUser = '';
    const hugeOverview = Array.from({ length: 12 }, (_, i) => `- 第 ${i + 1} 行：${'超长项目架构描述内容。'.repeat(6)}`).join('\n');
    const res = await autoConsolidate(cfg, {
      force: true,
      invoke: async ({ system, user }) => {
        capturedSystem = system;
        capturedUser = user;
        return JSON.stringify({
          summary: 'overview capped',
          actions: [{ op: 'update_overview', project: 'P', overview: hugeOverview }],
        });
      },
    });
    expect(res.status).toBe('ok');
    expect(capturedSystem).toContain(`<=8 lines and <=400 chars`);
    expect(capturedUser).not.toContain('UNIQUE_JOURNAL_SHOULD_NOT_ENTER_BG_PROMPT');
    const body = (await get(cfg, 'prj_P')).body.trim();
    expect(body.split('\n').filter((l) => l.trim()).length).toBeLessThanOrEqual(OVERVIEW_MAX_LINES);
    expect(body.length).toBeLessThanOrEqual(OVERVIEW_MAX_CHARS);
    expect((await lint(cfg)).filter((i) => i.msg.includes('project overview exceeds brief limit'))).toEqual([]);
  });

  it('enforces failure backoff circuit-breaker (1->6h, 2->24h, 3->paused), persists appliedActions (<=30), resets on manual success, and works without .git (M9)', async () => {
    const cfg = setup({ consolidate: { provider: 'pi', model: 'fast', auto: true, gitSnapshot: false } });
    const entry = path.join(cfg.vault, 'noop.cjs');
    writeFileSync(entry, 'process.exit(0);', 'utf8');
    // seed >30 linkable items + no .git dir
    const ids: string[] = [];
    for (let i = 0; i < 34; i++) {
      ids.push((await remember(cfg, { kind: 'lesson', title: `共享主题条目 ${i}`, body: '共享主题用于批量链接测试。', force: true })).meta.id);
    }

    // 1) initial successful run without .git persists appliedActions capped at 30 and consecutiveErrors=0
    const okRes = await autoConsolidate(cfg, {
      force: true,
      invoke: async ({ user }) => {
        const items = JSON.parse(user).new_items as { id: string; neighbors: { id: string }[] }[];
        return JSON.stringify({
          summary: 'batch link',
          actions: items.filter((x) => x.neighbors.length > 0).map((x) => ({ op: 'link', id: x.id, related: [x.neighbors[0].id] })),
        });
      },
    });
    expect(okRes.status).toBe('ok');
    expect(okRes.applied.length).toBeGreaterThan(30);
    const stOk = readAutoConsolidateState(cfg.cache)!;
    expect(stOk.consecutiveErrors).toBe(0);
    expect(stOk.appliedActions).toHaveLength(30);

    // 2) skipped_not_due preserves prior appliedActions and keeps consecutiveErrors=0
    const skipRes = await autoConsolidate(cfg, { invoke: async () => '{"actions":[]}' });
    expect(skipRes.status).toBe('skipped_not_due');
    expect(readAutoConsolidateState(cfg.cache)?.appliedActions).toHaveLength(30);
    expect(readAutoConsolidateState(cfg.cache)?.consecutiveErrors).toBe(0);

    // add fresh items so failures actually invoke model
    await new Promise((r) => setTimeout(r, 1100));
    await remember(cfg, { kind: 'lesson', title: '共享主题新条 A', body: '共享主题用于触发报错。', force: true });
    await remember(cfg, { kind: 'lesson', title: '共享主题新条 B', body: '共享主题用于触发报错。', force: true });

    const setAttemptHoursAgo = (hours: number) => {
      const st = readAutoConsolidateState(cfg.cache)!;
      st.lastAttemptAt = new Date(Date.now() - hours * 3_600_000).toISOString();
      writeFileSync(path.join(cfg.cache, 'auto-consolidate.json'), JSON.stringify(st, null, 2));
    };
    const due = { ...(await consolidationDue(cfg)), due: true };
    const spawnEnv = { ...process.env, AMEM_SKIP_AUTO_CONSOLIDATE: '0' };

    // Failure 1 -> consecutiveErrors=1, preserves appliedActions & lastSuccessAt, 6h cooldown
    await expect(autoConsolidate(cfg, { force: true, invoke: async () => { throw new Error('err-1'); } })).rejects.toThrow('err-1');
    const st1 = readAutoConsolidateState(cfg.cache)!;
    expect(st1.consecutiveErrors).toBe(1);
    expect(st1.lastSuccessAt).toBe(stOk.lastSuccessAt);
    expect(st1.appliedActions).toHaveLength(30);
    expect(readAutoConsolidateWarning(cfg)).toContain('上次静默整理失败');
    setAttemptHoursAgo(5);
    expect(await maybeSpawnAutoConsolidate(cfg, entry, due, spawnEnv)).toBe(false);
    setAttemptHoursAgo(7);
    expect(await maybeSpawnAutoConsolidate(cfg, entry, due, spawnEnv)).toBe(true);
    // claim written by maybeSpawnAutoConsolidate MUST preserve consecutiveErrors=1 so next error increments to 2
    expect(readAutoConsolidateState(cfg.cache)?.consecutiveErrors).toBe(1);

    // Failure 2 -> consecutiveErrors=2, 24h cooldown
    await expect(autoConsolidate(cfg, { force: true, invoke: async () => { throw new Error('err-2'); } })).rejects.toThrow('err-2');
    expect(readAutoConsolidateState(cfg.cache)?.consecutiveErrors).toBe(2);
    setAttemptHoursAgo(12);
    expect(await maybeSpawnAutoConsolidate(cfg, entry, due, spawnEnv)).toBe(false);
    setAttemptHoursAgo(25);
    expect(await maybeSpawnAutoConsolidate(cfg, entry, due, spawnEnv)).toBe(true);

    // Failure 3 -> consecutiveErrors=3, circuit breaker OPEN even after 72h
    await expect(autoConsolidate(cfg, { force: true, invoke: async () => { throw new Error('err-3'); } })).rejects.toThrow('err-3');
    expect(readAutoConsolidateState(cfg.cache)?.consecutiveErrors).toBe(3);
    setAttemptHoursAgo(72);
    expect(await maybeSpawnAutoConsolidate(cfg, entry, due, spawnEnv)).toBe(false);
    expect(readAutoConsolidateWarning(cfg)).toContain('连续失败 3 次并暂停');
    expect(readAutoConsolidateWarning({ cache: cfg.cache, lang: 'en' })).toContain('paused after 3 consecutive failures');

    // Manual autoConsolidate() still works and resets consecutiveErrors to 0
    const recovered = await autoConsolidate(cfg, { force: true, invoke: async () => '{"summary":"recovered","actions":[]}' });
    expect(recovered.status).toBe('ok');
    expect(readAutoConsolidateState(cfg.cache)?.consecutiveErrors).toBe(0);
    expect(readAutoConsolidateWarning(cfg)).toBeNull();
  });
});
