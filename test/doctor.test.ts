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

describe('init, doctor, expandHome, and project-scoped nudge', () => {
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

  it('nudge checks recent writes scoped to the current project and supports English', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-nudge-'));
    const vault = path.join(root, 'vault');
    const cache = path.join(root, 'cache');
    const dirA = path.join(root, 'work', 'proj-a');
    const dirB = path.join(root, 'work', 'proj-b');
    mkdirSync(vault);
    mkdirSync(dirA, { recursive: true });
    mkdirSync(dirB, { recursive: true });

    const cfg = { vault, cache, host: 'host-a', agent: 'claude', file: null };
    await remember(cfg, { kind: 'project', title: 'proj-a', body: '', extra: { paths: { 'host-a': dirA } } });
    await remember(cfg, { kind: 'project', title: 'proj-b', body: '', extra: { paths: { 'host-a': dirB } } });
    await addJournal(cfg, 'proj-a', 'Finished auth migration', '- Done: migrated tokens');

    const env = { ...process.env, AMEM_VAULT: vault, AMEM_CACHE: cache, AMEM_HOST: 'host-a', AMEM_CONFIG: path.join(root, 'none.json') };
    const onA = spawnSync(process.execPath, [cli, 'nudge', '--agent', 'claude', '--hook'], {
      input: JSON.stringify({ cwd: dirA }),
      env,
      encoding: 'utf8',
    });
    expect(onA.status).toBe(0);
    expect(onA.stdout).toBe('');

    const onB = spawnSync(process.execPath, [cli, 'nudge', '--agent', 'claude', '--hook', '--lang', 'en'], {
      input: JSON.stringify({ cwd: dirB }),
      env,
      encoding: 'utf8',
    });
    expect(onB.status).toBe(0);
    expect(onB.stdout).toContain('claude has written nothing to amem in the last 4 hours');

    // platform-scoped write matching the project's platforms counts as recent activity
    const dirC = path.join(root, 'work', 'proj-c');
    mkdirSync(dirC, { recursive: true });
    await remember(cfg, { kind: 'project', title: 'proj-c', body: '', platforms: ['halcon'], extra: { paths: { 'host-a': dirC } } });
    await remember(cfg, { kind: 'lesson', title: 'HALCON 平台经验', body: '平台通用结论。', scope: 'platform', platforms: ['halcon'] });
    const onC = spawnSync(process.execPath, [cli, 'nudge', '--agent', 'claude', '--hook'], {
      input: JSON.stringify({ cwd: dirC }),
      env,
      encoding: 'utf8',
    });
    expect(onC.status).toBe(0);
    expect(onC.stdout).toBe('');

    // independent mode via AMEM_INDEPENDENT stays silent on nudge
    const onInd = spawnSync(process.execPath, [cli, 'nudge', '--agent', 'claude', '--hook'], {
      input: JSON.stringify({ cwd: dirB }),
      env: { ...env, AMEM_INDEPENDENT: '1' },
      encoding: 'utf8',
    });
    expect(onInd.status).toBe(0);
    expect(onInd.stdout).toBe('');
  });
});
