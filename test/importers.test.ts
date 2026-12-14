import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.js';
import { claudeItems, clause, codexMemoryItems, codexSummaryItems, importItems, piItems, projectMatchersFromCards } from '../src/core/importers.js';
import { get, remember } from '../src/core/records.js';
import { scanAll } from '../src/core/vault.js';

function setup(agent: string): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-i-'));
  mkdirSync(path.join(root, 'vault'));
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'host-a', agent, file: null };
}

describe('importers', () => {
  it('parses pi MEMORY.md sections by tag', () => {
    const items = piItems('<!-- last updated: 2026-12-10 11:02:04 -->\n# 长期记忆\n\n## 稳定偏好 #preference\n\n- 删除要可恢复；先回收站。\n\n## 设备与网络 #env\n\n- 远端主机：dev-box = 198.51.100.10\n');
    expect(items.map((i) => [i.kind, i.title])).toEqual([['preference', '删除要可恢复'], ['fact', '远端主机']]);
    expect(items[1].verified_at).toBe('2026-12-10');
  });

  it('parses Codex summary and skips ad-hoc summaries', () => {
    const items = codexSummaryItems('## User Profile\n- x\n## User preferences\n\n- 变更前先备份配置；无依据时先确认。\n- 用本地 Git 身份。 [ad-hoc note]\n## General Tips\n- Report build and deployment separately.\n');
    expect(items.map((i) => i.kind)).toEqual(['preference', 'lesson']);
    expect(clause('- “清理数据要逐个清理”“以后也这么操作”: verify exact paths')).toBe('“清理数据要逐个清理”“以后也这么操作”');
  });

  it('parses Codex MEMORY.md task groups into project lessons', () => {
    const md = '# Task Group: Alpha-Service 缓存优化\n\nscope: 压测门禁。\napplies_to: cwd=/workspace/demo-app; reuse_rule=先留出再回归\n\n## Task 1: 压测, success\n\n### rollout_summary_files\n\n- rollout_summaries/2026-11-20T01-00-00-ab-x.md (cwd=/workspace/demo-app)\n\n## Reusable knowledge\n\n- 基准样本不能进测试集。\n\n# Task Group: Local Proxy Setup\n\n## Failures and how to do differently\n\n- x\n';
    const [a, b] = codexMemoryItems(md, [
      [/Alpha-Service/i, 'alpha-service'],
      [/demo-app/i, 'demo-app'],
    ]);
    expect(a).toMatchObject({ kind: 'lesson', title: 'Alpha-Service 缓存优化', projects: ['alpha-service', 'demo-app'], reuse_rule: '先留出再回归', evidence: ['codex:rollout_summaries/2026-11-20T01-00-00-ab-x.md'] });
    expect(a.created).toMatch(/^2026-11-20T12:00:00/);
    expect(a.body).toMatch(/^压测门禁。\n\n\*\*任务：\*\*\n- Task 1: 压测, success\n\n## Reusable knowledge\n\n- 基准样本/);
    expect(b.projects).toEqual([]);
  });

  it('builds Codex project matchers automatically from vault project cards and aliases', async () => {
    const cfg = setup('codex');
    await remember(cfg, { kind: 'project', title: 'alpha-service', body: '', extra: { aliases: ['缓存服务'] } });
    await remember(cfg, { kind: 'project', title: 'demo-app', body: '' });
    const matchers = projectMatchersFromCards(await scanAll(cfg));
    const md = '# Task Group: 缓存服务限流\n\napplies_to: cwd=/workspace/demo-app\n\n## Reusable knowledge\n\n- 加令牌桶。\n';
    const [item] = codexMemoryItems(md, matchers);
    expect(item.projects).toEqual(['alpha-service', 'demo-app']);
  });

  it('imports as active, redacts, flags cross-source similars, and is idempotent', async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'amem-cm-'));
    writeFileSync(path.join(dir, 'recycle.md'), '---\nname: recycle\ndescription: 删除要可恢复，先进回收站\nmetadata:\n  type: feedback\n---\n删除要可恢复：先进回收站再清理。token=abcd1234efgh5678\n');
    const claude = setup('claude');
    const r1 = await importItems(claude, await claudeItems(dir, new Map([['recycle', null]])));
    expect(r1.imported).toBe(1);
    const rec = await get(claude, r1.items[0].id!);
    expect(rec.meta).toMatchObject({ kind: 'preference', status: 'active', source: { agent: 'claude' } });
    expect(rec.body).toContain('[REDACTED:secret-assignment]');

    const pi = { ...claude, agent: 'pi' };
    const r2 = await importItems(pi, piItems('## 稳定偏好 #preference\n- 删除要可恢复：先进回收站再清理。\n'));
    expect(r2.items[0].similar).toEqual([r1.items[0].id]);
    expect((await importItems(pi, piItems('## 稳定偏好 #preference\n- 删除要可恢复：先进回收站再清理。\n'))).skipped).toBe(1);
  });
});
