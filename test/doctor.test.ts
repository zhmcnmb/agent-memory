import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { init } from '../src/cli/main.js';
import { expandHome, loadConfig } from '../src/core/config.js';
import { doctor, renderDoctor } from '../src/core/doctor.js';
import { addJournal } from '../src/core/journal.js';
import { remember } from '../src/core/records.js';

const cli = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/cli/main.js');

describe('init, doctor, expandHome', () => {
  it('expands leading ~ and initializes vault + config with lang', async () => {
    expect(expandHome('~/.agent-memory', '/home/tester')).toBe(path.join('/home/tester', '.agent-memory'));
    expect(expandHome('~\\notes', 'C:\\Users\\tester')).toBe(path.join('C:\\Users\\tester', 'notes'));

    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-init-'));
    const cfgFile = path.join(root, 'cfg', 'config.json');
    const vault = path.join(root, 'vault');
    const res = await init({ config: cfgFile, vault, host: 'host-a', lang: 'en' });
    expect(res).toEqual({ vault: path.resolve(vault), config: path.resolve(cfgFile) });

    const saved = JSON.parse(readFileSync(cfgFile, 'utf8'));
    expect(saved).toMatchObject({ host: 'host-a', lang: 'en' });
    const loaded = loadConfig({}, { AMEM_CONFIG: cfgFile });
    expect(loaded).toMatchObject({ vault: path.resolve(vault), host: 'host-a', lang: 'en' });
  });

  it('doctor reports healthy environment and flags broken config or .amv.json', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-doc-'));
    const vault = path.join(root, 'vault');
    const cache = path.join(root, 'cache');
    const cfgFile = path.join(root, 'config.json');
    await init({ config: cfgFile, vault, host: 'host-a' });

    const ok = await doctor({ cache }, { cwd: root, env: { AMEM_CONFIG: cfgFile } });
    expect(ok.ok).toBe(true);
    expect(ok.checks.some((c) => c.name === 'stats')).toBe(true);
    expect(renderDoctor(ok)).toContain('doctor: ok');

    const stRun = spawnSync(process.execPath, [cli, 'stats', '--days', '7', '--json'], {
      env: { ...process.env, AMEM_VAULT: vault, AMEM_CACHE: cache, AMEM_CONFIG: path.join(root, 'none.json') },
      encoding: 'utf8',
    });
    expect(stRun.status).toBe(0);
    expect(JSON.parse(stRun.stdout)).toMatchObject({ windowDays: 7, searches: 0, nonEmptyRate: null });

    writeFileSync(path.join(vault, '.amv.json'), '{broken');
    const badAmv = await doctor({ cache }, { cwd: root, env: { AMEM_CONFIG: cfgFile } });
    expect(badAmv.ok).toBe(false);
    expect(badAmv.checks.find((c) => c.name === 'vault')?.status).toBe('error');

    const r = spawnSync(process.execPath, [cli, 'doctor', '--json'], {
      env: { ...process.env, AMEM_VAULT: vault, AMEM_CACHE: cache, AMEM_CONFIG: path.join(root, 'none.json') },
      encoding: 'utf8',
    });
    expect(r.status).toBe(1);
    expect(JSON.parse(r.stdout).ok).toBe(false);
  });

  it('doctor reports Codex brief budget pressure, consolidate circuit-breaker/appliedActions, and never warns on missing .git', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-doc-m7-'));
    const vault = path.join(root, 'vault');
    const cache = path.join(root, 'cache');
    const work = path.join(root, 'work', 'P');
    const cfgFile = path.join(root, 'config.json');
    mkdirSync(work, { recursive: true });
    await init({ config: cfgFile, vault, host: 'host-a' });
    writeFileSync(
      cfgFile,
      JSON.stringify({ vault, host: 'host-a', consolidate: { provider: 'pi', model: 'fast', auto: true, gitSnapshot: false } }),
    );
    const cfg = loadConfig({ cache }, { AMEM_CONFIG: cfgFile });
    await remember(cfg, { kind: 'project', title: 'P', body: '简短概览', extra: { paths: { 'host-a': work } }, byHuman: true });
    await remember(cfg, { kind: 'lesson', title: '关键坑点', body: '详情', projects: ['P'] });

    // 1) healthy without .git: no git warning, brief check OK, appliedActions displayed cleanly
    mkdirSync(cache, { recursive: true });
    writeFileSync(
      path.join(cache, 'auto-consolidate.json'),
      JSON.stringify({
        lastAttemptAt: '2026-12-30T10:00:00+08:00',
        lastSuccessAt: '2026-12-30T10:00:00+08:00',
        status: 'ok',
        provider: 'pi',
        model: 'fast',
        consecutiveErrors: 0,
        appliedActions: [
          { op: 'merge', target: 'les_1,les_2', resultId: 'les_M1' },
          { op: 'link', target: 'les_A->les_B' },
          { op: 'link', target: 'les_C->les_D' },
        ],
      }),
    );
    const healthy = await doctor({ cache }, { cwd: work, env: { AMEM_CONFIG: cfgFile } });
    expect(healthy.ok).toBe(true);
    expect(healthy.checks.some((c) => /git/i.test(c.detail) && c.status !== 'ok')).toBe(false);
    const consOk = healthy.checks.find((c) => c.name === 'consolidate')!;
    expect(consOk.status).toBe('ok');
    expect(consOk.detail).toContain('last applied: 1 merge, 2 link');
    expect(consOk.detail).toContain('les_M1');
    const briefOk = healthy.checks.find((c) => c.name === 'brief')!;
    expect(briefOk.status).toBe('ok');
    expect(briefOk.detail).toMatch(/^codex \d+\/4500 chars \(pref=0, journal=0, index=1, cut=none\)$/);

    // 2) circuit-breaker tripped (>=3 consecutive errors) -> consolidate WARN with paused state
    writeFileSync(
      path.join(cache, 'auto-consolidate.json'),
      JSON.stringify({
        lastAttemptAt: '2026-12-30T11:00:00+08:00',
        status: 'error',
        provider: 'pi',
        model: 'fast',
        consecutiveErrors: 3,
        error: 'runner timed out',
      }),
    );
    const tripped = await doctor({ cache }, { cwd: work, env: { AMEM_CONFIG: cfgFile } });
    const consWarn = tripped.checks.find((c) => c.name === 'consolidate')!;
    expect(consWarn.status).toBe('warn');
    expect(consWarn.detail).toContain('consecutiveErrors=3');
    expect(consWarn.detail).toContain('paused');

    // 3) flood global preferences, project knowledge & journals so Codex 4500 budget cuts index -> brief WARN
    for (let i = 0; i < 10; i++) {
      await remember(cfg, { kind: 'lesson', title: `项目关键经验编号 ${i} 与部署约束`, body: `细节 ${i}`, projects: ['P'], force: true });
    }
    for (let i = 0; i < 20; i++) {
      await remember(cfg, {
        kind: 'preference',
        title: `全局偏好 ${i}`,
        body: `这是第 ${i} 条占据 Codex 4500 预算的全局偏好，用来模拟偏好挤压索引的场景。`.repeat(5),
        force: true,
      });
    }
    for (let i = 0; i < 5; i++) {
      await addJournal(cfg, 'P', `进展 ${i}`, `- 做了：${'详细阶段进展描述用于占满预算。'.repeat(12)}`);
    }
    const squeezed = await doctor({ cache }, { cwd: work, env: { AMEM_CONFIG: cfgFile } });
    const briefWarn = squeezed.checks.find((c) => c.name === 'brief')!;
    expect(briefWarn.status).toBe('warn');
    expect(briefWarn.detail).toMatch(/cut=.*(?:index|pref):/);
  });
});
