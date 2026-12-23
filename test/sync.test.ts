import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.js';
import { syncAll } from '../src/core/sync.js';

function setup() {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-s-'));
  const vault = path.join(root, 'vault'), home = path.join(root, 'home');
  for (const d of [`${vault}/rules`, `${vault}/skills/demo`, `${home}/skills/demo`]) mkdirSync(d, { recursive: true });
  const target = path.join(home, 'AGENTS.md');
  writeFileSync(`${vault}/rules/agents.md`, `---\ntargets: { host-a: '${target.replaceAll('\\', '/')}' }\n---\n# 规则\n- 一\n`);
  writeFileSync(`${vault}/.amv.json`, JSON.stringify({ amv: 1, skills_dir: { 'host-a': path.join(home, 'skills') } }));
  writeFileSync(`${vault}/skills/demo/SKILL.md`, '---\nname: demo\n---\nv1\n');
  const cfg: Config = { vault, cache: path.join(root, 'cache'), host: 'host-a', agent: 'claude', file: null };
  return { cfg, vault, home, target };
}

describe('sync', () => {
  it('copies, adopts the side that changed, keeps native BOM/CRLF, and stops on two-sided edits', async () => {
    const { cfg, vault, home, target } = setup();
    writeFileSync(target, '﻿# 规则\r\n- 一\r\n'); // same content, native style
    let r = await syncAll(cfg);
    expect(r).toMatchObject({ written: [path.join(home, 'skills/demo/SKILL.md')], conflicts: [], unchanged: 1 });

    writeFileSync(`${vault}/rules/agents.md`, readFileSync(`${vault}/rules/agents.md`, 'utf8').replace('- 一', '- 一\n- 二'));
    r = await syncAll(cfg);
    expect(r.written).toEqual([target]);
    expect(readFileSync(target, 'utf8')).toBe('﻿# 规则\r\n- 一\r\n- 二\r\n');

    writeFileSync(target, '﻿# 规则\r\n- 三\r\n'); // an agent edits the native file
    writeFileSync(path.join(home, 'skills/demo/run.py'), 'print(1)\n'); // and adds a file to a managed skill
    r = await syncAll(cfg);
    expect(r.adopted.sort()).toEqual(['rules/agents.md', 'skills/demo/run.py']);
    expect(readFileSync(`${vault}/rules/agents.md`, 'utf8')).toMatch(/targets:[\s\S]*---\n# 规则\n- 三\n$/);
    expect(readFileSync(`${vault}/skills/demo/run.py`, 'utf8')).toBe('print(1)\n');

    writeFileSync(target, '# 规则\n- 四\n');
    writeFileSync(`${vault}/rules/agents.md`, readFileSync(`${vault}/rules/agents.md`, 'utf8').replace('- 三', '- 五'));
    r = await syncAll(cfg);
    expect(r.conflicts).toHaveLength(1);
    expect(readFileSync(target, 'utf8')).toBe('# 规则\n- 四\n');
    r = await syncAll(cfg, { prefer: 'vault' });
    expect(readFileSync(target, 'utf8')).toBe('# 规则\n- 五\n');
    expect((await syncAll(cfg)).unchanged).toBe(3);

    writeFileSync(target, ''); // a tool truncated the native file
    r = await syncAll(cfg);
    expect(r.adopted).toEqual([]);
    expect(r.conflicts).toHaveLength(1);
    writeFileSync(target, '# 规则\n- 五\n');
    writeFileSync(`${vault}/rules/broken.md`, '---\ntargets: [unclosed\n---\nx\n');
    r = await syncAll(cfg);
    expect(r.errors[0]).toMatch(/^rules\/broken\.md/);
    expect(r.unchanged).toBe(3); // the healthy rule and skills still sync
  });

  it('keeps the baseline when the vault is missing, so a later one-sided edit is not a conflict', async () => {
    const { cfg, vault, target } = setup();
    await syncAll(cfg);
    await expect(syncAll({ ...cfg, vault: `${vault}-gone` })).rejects.toThrow(/ENOENT/);
    writeFileSync(target, '# 规则\n- 二\n');
    expect(await syncAll(cfg)).toMatchObject({ adopted: ['rules/agents.md'], conflicts: [] });
  });

  it('normalizes BOM/CRLF for text skills without false adopt or conflict', async () => {
    const { cfg, vault, home } = setup();
    const nativeSkill = path.join(home, 'skills/demo/SKILL.md');
    writeFileSync(nativeSkill, '\uFEFF---\r\nname: demo\r\n---\r\nv1\r\n');
    let r = await syncAll(cfg);
    expect(r.conflicts).toEqual([]);
    expect(r.adopted).toEqual([]);
    expect(r.written).toEqual([path.join(home, 'AGENTS.md')]);

    writeFileSync(`${vault}/skills/demo/SKILL.md`, '---\nname: demo\n---\nv2\n');
    r = await syncAll(cfg);
    expect(r.written).toEqual([nativeSkill]);
    expect(readFileSync(nativeSkill, 'utf8')).toBe('\uFEFF---\r\nname: demo\r\n---\r\nv2\r\n');
  });

  it('refuses to adopt whitespace-only/BOM-only target files and tolerates UTF-8 BOM in .amv.json', async () => {
    const { cfg, vault, target } = setup();
    writeFileSync(`${vault}/.amv.json`, '\uFEFF' + readFileSync(`${vault}/.amv.json`, 'utf8'));
    await syncAll(cfg);
    writeFileSync(target, '\uFEFF   \r\n\t\r\n');
    const r = await syncAll(cfg);
    expect(r.adopted).toEqual([]);
    expect(r.conflicts).toHaveLength(1);
    expect(readFileSync(`${vault}/rules/agents.md`, 'utf8')).toContain('# 规则');
  });
});
