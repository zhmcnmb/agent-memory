import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { autoConsolidate, extractJsonObject, readAutoConsolidateState, readAutoConsolidateWarning } from '../src/core/auto_consolidate.js';
import { brief } from '../src/core/brief.js';
import { loadConfig, type Config } from '../src/core/config.js';
import { consolidationDue, consolidationPlan, markConsolidated } from '../src/core/consolidate.js';
import { addJournal } from '../src/core/journal.js';
import { lint } from '../src/core/lint.js';
import { maintain } from '../src/core/maintain.js';
import { validate } from '../src/core/model.js';
import { get, remember, supersede, update } from '../src/core/records.js';
import { readReinforce, reinforceIds } from '../src/core/reinforce.js';
import { readRecord, resolveInVault, serialize } from '../src/core/vault.js';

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
    expect(rein[v2.meta.id]?.uses).toBeGreaterThanOrEqual(1);

    // supersede() inherits topic_key; update() can clear it with null
    const v3 = await supersede(cfg, [v2.meta.id], { title: 'Camera05 再调阈值', body: '下限 0.036。', verified_at: '2026-12-16' });
    expect(v3.meta.topic_key).toBe('camera05/thresholds');
    const cleared = await update(cfg, v3.meta.id, { topic_key: null });
    expect(cleared.meta.topic_key).toBeUndefined();

    // journal topic_key also auto-supersedes previous active journal in the same project
    const j1 = await addJournal(cfg, 'P', '阶段 1', '- 做了：第一步', undefined, 'task/camera05');
    const j2 = await addJournal(cfg, 'P', '阶段 2', '- 做了：第二步', undefined, 'task/camera05');
    expect(j2.meta.supersedes).toEqual([j1.meta.id]);
    expect((await get(cfg, j1.meta.id)).meta.status).toBe('superseded');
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

  it('triggers consolidationDue on elapsed intervalDays, expired records, and journal pileup', async () => {
    const cfg = setup({ consolidate: { intervalDays: 7 } });
    await remember(cfg, { kind: 'project', title: 'P', body: '' });
    await markConsolidated(cfg);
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
  it('applies whitelisted model actions safely, protects fixed records, updates project overview, and hides foreground nag in brief', async () => {
    const cfg = setup({ consolidate: { provider: 'pi', model: 'custom/fast-model', gitSnapshot: true } });
    initGitVault(cfg.vault);
    const cwd = path.join(cfg.vault, '..', 'work', 'P');
    await remember(cfg, { kind: 'project', title: 'P', body: '', extra: { paths: { 'host-a': cwd } } });

    const d1 = await remember(cfg, { kind: 'lesson', title: '构建需要 Release 模式', body: '调试必须用 Release。', projects: ['P'], force: true });
    const d2 = await remember(cfg, { kind: 'lesson', title: 'Release 构建注意事项', body: '不要用 Debug 产物上线。', projects: ['P'], force: true });
    const fixedPref = await remember(cfg, {
      kind: 'preference',
      title: '人工锁定偏好',
      body: '这是一个非常长的人工批准偏好，用来验证自动整理绝不会私自改写锁定条目。'.repeat(6),
      byHuman: true,
    });
    const flexPref = await remember(cfg, {
      kind: 'preference',
      title: '可压缩偏好',
      body: '第一段很长用于测试自动压短功能是否能够通过 supersede 生成更简洁的一句话偏好同时保留原始版本以便追溯，这里多加一些文字让第一段长度超过一百五十个字符触发长偏好检查条件。'.repeat(2),
    });

    const plan = await consolidationPlan(cfg);
    expect(plan.longPreferences.some((p) => p.id === fixedPref.meta.id && p.fixed)).toBe(true);

    const res = await autoConsolidate(cfg, {
      force: true,
      invoke: async () =>
        '```json\n' +
        JSON.stringify({
          summary: 'merged duplicate release lessons and shortened one preference',
          actions: [
            { op: 'merge', old_ids: [d1.meta.id, d2.meta.id], kind: 'lesson', title: '统一 Release 构建约束', body: '上线与验收均使用 Release 构建。', topic_key: 'build/release' },
            { op: 'shorten_preference', id: fixedPref.meta.id, body: '试图改写锁定偏好' },
            { op: 'shorten_preference', id: flexPref.meta.id, body: '保持偏好首段简短明确。' },
            { op: 'update_overview', project: 'P', overview: '- 主入口为 Release 构建。\n- 禁止 Debug 产物上线。' },
          ],
        }) +
        '\n```',
    });

    expect(res.status).toBe('ok');
    expect(res.applied.map((a) => a.op)).toEqual(['merge', 'shorten_preference', 'update_overview']);
    expect(res.skipped.some((s) => s.target === fixedPref.meta.id && /fixed/.test(s.reason))).toBe(true);
    expect((await get(cfg, d1.meta.id)).meta.status).toBe('superseded');
    expect((await get(cfg, d2.meta.id)).meta.status).toBe('superseded');
    expect((await get(cfg, fixedPref.meta.id)).meta.status).toBe('active');
    expect((await get(cfg, 'prj_P')).body).toContain('主入口为 Release 构建');
    expect(readAutoConsolidateState(cfg.cache)?.status).toBe('ok');

    // foreground brief suppresses consolidation nag when auto-bg provider is enabled, and honors afterCompact hint
    const b = await brief(cfg, { agent: 'agy', cwd, env: {}, afterCompact: true });
    expect(b.text).not.toContain('记忆待整合');
    expect(b.text).toContain('刚完成上下文压缩');
  });

  it('records failure state fail-open and surfaces warning in brief; config loads consolidate env overrides', async () => {
    const cfg = setup({ consolidate: { provider: 'openai', model: 'gpt-4o-mini', gitSnapshot: false } });
    await remember(cfg, { kind: 'lesson', title: '触发项', body: '内容' });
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
  });
});
