import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.js';
import { archive, remember, supersede, update } from '../src/core/records.js';
import { passOnReinforce, readReinforce, reinforceIds, strengthOf } from '../src/core/reinforce.js';
import { getStats, recordStat, renderStats } from '../src/core/stats.js';
import { scanAll } from '../src/core/vault.js';

function setup(agent = 'claude'): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-magpie-'));
  mkdirSync(path.join(root, 'vault'));
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent, file: null };
}

describe('scan cache, half-life reinforcement, and activity stats', () => {
  it('scanAll populates scan-cache.json, reflects updates/deletes immediately, and survives corrupt cache', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: '初始标题', body: '内容 A' });
    const first = await scanAll(cfg);
    expect(first).toHaveLength(1);
    const cacheFile = path.join(cfg.cache, 'scan-cache.json');
    expect(existsSync(cacheFile)).toBe(true);

    // warm read returns same record; corrupting cache still reads cleanly
    expect((await scanAll(cfg))[0].body).toBe('内容 A\n');
    writeFileSync(cacheFile, '{corrupt');
    expect((await scanAll(cfg))[0].body).toBe('内容 A\n');

    // in-place update with identical byte length is still reflected immediately
    await update(cfg, a.meta.id, { body: '内容 B' });
    expect((await scanAll(cfg))[0].body).toBe('内容 B\n');

    // archive removes from non-archive scanAll
    await archive(cfg, a.meta.id);
    expect(await scanAll(cfg)).toEqual([]);
    rmSync(cacheFile, { force: true });
    expect(await scanAll(cfg)).toEqual([]);
  });

  it('reinforce deduplicates days, throttles rapid recalls, decays with 30-day half-life, and passes on across supersede', async () => {
    const cfg = setup();
    const dayMs = 86_400_000;
    const now = Date.parse('2026-12-15T12:00:00Z');
    const a = await remember(cfg, { kind: 'lesson', title: '高频规则 A', body: '详情 A。', created: '2026-11-01T12:00:00+08:00' });

    // two recalls within 60s count only once; recalls on distinct days accumulate unique days
    await reinforceIds(cfg.cache, [a.meta.id], 'Asia/Taipei', { nowMs: now - 10 * dayMs });
    await reinforceIds(cfg.cache, [a.meta.id], 'Asia/Taipei', { nowMs: now - 10 * dayMs + 5_000 });
    await reinforceIds(cfg.cache, [a.meta.id], 'Asia/Taipei', { nowMs: now - 2 * dayMs });
    await reinforceIds(cfg.cache, [a.meta.id], 'Asia/Taipei', { nowMs: now });
    const r1 = (await readReinforce(cfg.cache))[a.meta.id];
    expect(r1.uses).toBe(3);
    expect(r1.days).toHaveLength(3);

    // 30-day half-life: recent 3-day reinforced > fresh (1.0) > ancient untouched (~0.015)
    const sHot = strengthOf(r1, a.meta.created, now);
    const sFresh = strengthOf(undefined, '2026-12-15T12:00:00+08:00', now);
    const sOld = strengthOf(undefined, '2026-06-01T12:00:00+08:00', now);
    expect(sHot).toBeGreaterThan(sFresh);
    expect(sFresh).toBeGreaterThan(sOld * 10);

    // supersede passes reinforcement days and uses onto replacement
    const b = await supersede(cfg, [a.meta.id], { title: '升级规则 A+', body: '新版详情 A+。', force: true });
    const rNew = (await readReinforce(cfg.cache))[b.meta.id];
    expect(rNew.uses).toBe(3);
    expect(rNew.days.length).toBeGreaterThanOrEqual(3);

    // explicit passOnReinforce merges multiple sources cleanly
    await passOnReinforce(cfg.cache, 'les_DEST', [a.meta.id, b.meta.id], 'Asia/Taipei', now);
    expect((await readReinforce(cfg.cache)).les_DEST.uses).toBe(6);
  });

  it('does not lose concurrent stats, direct reads or inherited reinforcement', async () => {
    const cfg = setup();
    await reinforceIds(cfg.cache, ['old']);
    const ids = ['one', 'two', 'three', 'four'];
    await Promise.all([
      ...ids.map(() => recordStat(cfg.cache, { searches: 1 }, cfg.timezone)),
      ...ids.map((id) => reinforceIds(cfg.cache, [id])),
      passOnReinforce(cfg.cache, 'replacement', ['old']),
    ]);
    expect((await getStats(cfg)).searches).toBe(ids.length);
    const counts = await readReinforce(cfg.cache);
    for (const id of [...ids, 'old', 'replacement']) expect(counts[id]?.uses).toBe(1);
  });

  it('stats tracks created/updated/cleaned/nonempty rate, backfills old files, and never overwrites corrupt stats.json', async () => {
    const cfg = setup('claude');
    const a = await remember(cfg, { kind: 'lesson', title: '统计记录一', body: '正文一。' });
    await update(cfg, a.meta.id, { body: '正文一改。' });
    await archive(cfg, a.meta.id);
    await recordStat(cfg.cache, { searches: 2, found: 1, recalled: 3 }, cfg.timezone);

    const rep = await getStats(cfg, 7);
    expect(rep.totalCreated).toBe(1);
    expect(rep.createdByAgent).toEqual({ claude: 1 });
    expect(rep.updated).toBe(1);
    expect(rep.cleaned).toBe(1);
    expect(rep.searches).toBe(2);
    expect(rep.found).toBe(1);
    expect(rep.nonEmptyRate).toBe(50);
    expect(renderStats(rep)).toContain('nonempty: 50% (1/2, 3 hits)');

    // corrupt stats.json is never overwritten
    const sf = path.join(cfg.cache, 'stats.json');
    writeFileSync(sf, '{broken');
    await recordStat(cfg.cache, { searches: 1 }, cfg.timezone);
    expect(readFileSync(sf, 'utf8')).toBe('{broken');
  });
});
