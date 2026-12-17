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
});
