import { spawn } from 'node:child_process';
import { mkdtempSync, promises as fs, symlinkSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { assertTransition, newId, recordPath, slug, ulid, validate, type Meta } from '../src/core/model.js';
import { redact, scan } from '../src/core/redact.js';
import { atomicWrite, listFiles, parse, resolveInVault, serialize } from '../src/core/vault.js';

const tmp = () => mkdtempSync(path.join(os.tmpdir(), 'amem-'));

const base = (over: Partial<Meta> = {}): Meta => ({
  amv: 1,
  id: newId('lesson'),
  kind: 'lesson',
  title: 'Windows 下调用 qmd 要绕过 npm shim',
  status: 'active',
  scope: 'global',
  source: { agent: 'codex', host: 'host-a' },
  created: '2026-12-11T13:30:00+08:00',
  ...over,
});

describe('model', () => {
  it('ulid is 26 Crockford chars and time-ordered', () => {
    const a = ulid(1_700_000_000_000), b = ulid(1_700_000_000_001);
    expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(a.slice(0, 10) < b.slice(0, 10)).toBe(true);
  });

  it('validates required fields and kind rules', () => {
    expect(validate(base())).toEqual([]);
    expect(validate(base({ kind: 'fact', id: newId('fact') }))).toContain('fact needs verified_at (a real date YYYY-MM-DD)');
    expect(validate(base({ scope: 'project' }))).toContain('projects required for this scope/kind');
    expect(validate(base({ created: '2026-12-11 13:30' }))).toContain('created must be a valid ISO 8601 time with offset');
    expect(validate(base({ created: '2026-02-30T10:00:00+08:00' }))).toContain('created must be a valid ISO 8601 time with offset');
    expect(validate(base({ id: 'pref_X' }))).toContain('id must start with les_');
    expect(validate(base({ kind: 'journal', id: newId('journal'), scope: 'global', projects: ['P'] }))).toContain('journal must have scope=project');
    expect(validate(base({ kind: 'project', id: 'prj_P', scope: 'global', projects: ['P'] }))).toContain('project must have scope=project');
  });

  it('builds collision-free, Windows-safe paths', () => {
    const m = base();
    expect(recordPath(m, 'host-a')).toMatch(/^lessons\/20261211-host-a-[0-9A-Z]{8}-Windows-下调用-qmd-要绕过-npm-shim\.md$/);
    expect(recordPath(base({ kind: 'journal', id: newId('journal'), projects: ['demo-app'] }), 'h')).toMatch(/^projects\/demo-app\/journal\//);
    expect(() => recordPath(base({ kind: 'journal', id: newId('journal'), projects: ['CON'] }), 'h')).toThrow(/invalid project id/);
    expect(() => recordPath(base({ kind: 'journal', id: newId('journal'), projects: ['../x'] }), 'h')).toThrow();
    expect(slug('a/b:c*?"<>|  d. ')).toBe('a-b-c-d');
    expect(slug('...')).toBe('untitled');
  });

  it('enforces the status machine', () => {
    expect(() => assertTransition('proposed', 'active')).not.toThrow();
    expect(() => assertTransition('archived', 'active')).toThrow();
  });
});

describe('frontmatter round trip', () => {
  it('keeps unknown keys, comments and order; normalizes BOM/CRLF', () => {
    const src = '\uFEFF---\r\namv: 1\r\nid: les_1\r\naliases: [别名] # human comment\r\ncssclasses: wide\r\ntitle: 旧标题\r\n---\r\n正文\r\n';
    const p = parse(src);
    expect(p.meta.aliases).toEqual(['别名']);
    const out = serialize({ ...p.meta, title: '新标题', tags: ['qmd'] }, p.body, p.doc);
    expect(out).toBe('---\namv: 1\nid: les_1\naliases: [ 别名 ] # human comment\ncssclasses: wide\ntitle: 新标题\ntags: [ qmd ]\n---\n正文\n');
    expect(parse(out).meta).toMatchObject({ title: '新标题', cssclasses: 'wide' });
  });

  it('writes flow-style source and LF only', () => {
    const out = serialize(base() as unknown as Record<string, unknown>, 'x');
    expect(out).toContain('source: { agent: codex, host: host-a }');
    expect(out).not.toContain('\r');
  });
});

describe('vault io', () => {
  it('rejects escapes and symlinked parents', async () => {
    const v = tmp(), outside = tmp();
    expect(() => resolveInVault(v, '../x.md')).toThrow(/escapes/);
    expect(() => resolveInVault(v, path.resolve(outside, 'x.md'))).toThrow(/escapes/);
    try {
      symlinkSync(outside, path.join(v, 'lessons'), 'junction');
    } catch {
      return; // no symlink privilege on this Windows account
    }
    expect(() => resolveInVault(v, 'lessons/new/x.md')).toThrow(/link/);
    // also reject file-level symlinks pointing outside the vault
    await fs.mkdir(path.join(v, 'facts'), { recursive: true });
    await fs.writeFile(path.join(outside, 'secret.md'), 'outside');
    try {
      symlinkSync(path.join(outside, 'secret.md'), path.join(v, 'facts', 'escape.md'), 'file');
      expect(() => resolveInVault(v, 'facts/escape.md')).toThrow(/link/);
    } catch {
      // file symlink may require Developer Mode / SeCreateSymbolicLinkPrivilege on Windows
    }
  });

  it('atomic write: exclusive refuses to overwrite, leaves no temp files', async () => {
    const v = tmp();
    const f = resolveInVault(v, 'lessons/a.md');
    await atomicWrite(f, 'one');
    await expect(atomicWrite(f, 'two', { exclusive: true })).rejects.toThrow();
    await atomicWrite(f, 'three');
    expect(await fs.readFile(f, 'utf8')).toBe('three');
    expect(await fs.readdir(path.dirname(f))).toEqual(['a.md']);
    expect(await listFiles(v)).toEqual(['lessons/a.md']);
  });
});

describe('redact', () => {
  const secrets = [
    'key ' + 'sk-ant-' + 'api03-abcdefghijklmnopqrstuvwxyz012345',
    'ghp_' + 'a1B2'.repeat(9),
    'AKIA' + 'ABCDEFGHIJKLMNOP',
    'Authorization: Bearer ' + 'eyJhbGciOiJIUzI1NiJ9.abcdefghij',
    'mysql://root:hunter22@db:3306/x',
    'Server=x;User Id=sa;Password=Pa55word;',
    'OPENAI_API_KEY=abcd1234efgh5678ijkl',
    'SERVICE_TOKEN=abcdefghijklmnopqrstuvwx',
    'mysql://root:pa:ss@db/x',
    '-----BEGIN ' + 'OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXk\n-----END ' + 'OPENSSH PRIVATE KEY-----',
  ];
  const safe = [
    'TimeoutMs=5000, RetryCount=3',
    'MAX_TOKEN=4096',
    'ACCESS_KEY=ZONE_EAST_A',
    'API_KEY=${OPENAI_API_KEY}',
    'token budget: 8000',
    'git commit 3f2a9c1e8b7d6a5f4e3d2c1b0a9f8e7d6c5b4a39',
    'https://github.com/owner/repo',
    '阈值 password 字段不要写进日志',
  ];
  it.each(secrets)('finds %s', (s) => {
    expect(scan(s).length).toBeGreaterThan(0);
    expect(redact(s)).toContain('[REDACTED:');
  });
  it.each(safe)('ignores %s', (s) => expect(scan(s)).toEqual([]));
});

describe('lock', () => {
  it('a reclaimed lock is not deleted by its old holder', async () => {
    const cache = tmp();
    const { withLock } = await import('../src/core/lock.js');
    await withLock(cache, async () => {
      const dir = path.join(cache, 'locks', 'vault.lock');
      await fs.rm(dir, { recursive: true }); // simulate eviction + new holder
      await fs.mkdir(dir);
      await fs.writeFile(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now(), token: 'other' }));
    });
    expect(await fs.readdir(path.join(cache, 'locks'))).toEqual(['vault.lock']);
  });

  it('10 processes x 20 increments lose nothing and leave no lock', async () => {
    const cache = tmp();
    const counter = path.join(cache, 'n.txt');
    await fs.writeFile(counter, '0');
    const lockJs = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/core/lock.js');
    const script = `
      const { withLock } = await import(${JSON.stringify('file://' + lockJs.replaceAll('\\', '/'))});
      const fs = await import('node:fs/promises');
      for (let i = 0; i < 20; i++) await withLock(${JSON.stringify(cache)}, async () => {
        const n = Number(await fs.readFile(${JSON.stringify(counter)}, 'utf8'));
        await fs.writeFile(${JSON.stringify(counter)}, String(n + 1));
      });`;
    const run = () =>
      new Promise<number>((res) => spawn(process.execPath, ['--input-type=module', '-e', script], { stdio: 'inherit' }).on('exit', (c) => res(c ?? 1)));
    expect(await Promise.all(Array.from({ length: 10 }, run))).toEqual(Array(10).fill(0));
    expect(await fs.readFile(counter, 'utf8')).toBe('200');
    expect(await fs.readdir(path.join(cache, 'locks'))).toEqual([]);
  }, 60_000);
});

describe('vault timezone', () => {
  it('writes the same calendar date for the same instant on any host', async () => {
    const { isoNow, tzSuffix } = await import('../src/core/model.js');
    const d = new Date('2026-12-14T05:30:00Z'); // 13:30 in Taipei, 21:30 the day before in Los Angeles
    expect(isoNow('Asia/Taipei', d)).toBe('2026-12-14T13:30:00+08:00');
    expect(isoNow('America/Los_Angeles', d)).toBe('2026-12-13T21:30:00-08:00');
    expect(tzSuffix('Asia/Kolkata', d)).toBe('+05:30');
    expect(Date.parse(isoNow('Asia/Taipei', d))).toBe(d.getTime());
    // an imported day keeps that day's offset, not today's (DST)
    const { noonOn } = await import('../src/core/model.js');
    expect(noonOn('2026-07-15', 'America/Los_Angeles')).toBe('2026-07-15T12:00:00-07:00');
    expect(noonOn('2026-01-15', 'America/Los_Angeles')).toBe('2026-01-15T12:00:00-08:00');
  });

  it('reads the zone from .amv.json and rejects a bad one', async () => {
    const { loadConfig } = await import('../src/core/config.js');
    const vault = mkdtempSync(path.join(os.tmpdir(), 'amem-tz-'));
    expect(loadConfig({ vault }, {}).timezone).toBeUndefined();
    await fs.writeFile(path.join(vault, '.amv.json'), JSON.stringify({ amv: 1, timezone: 'Asia/Taipei' }));
    expect(loadConfig({ vault }, {}).timezone).toBe('Asia/Taipei');
    await fs.writeFile(path.join(vault, '.amv.json'), JSON.stringify({ amv: 1, timezone: 'Taipei' }));
    expect(() => loadConfig({ vault }, {})).toThrow(/bad .amv.json timezone/);
  });

  it('lint flags timestamps outside the vault zone', async () => {
    const { lint } = await import('../src/core/lint.js');
    const vault = mkdtempSync(path.join(os.tmpdir(), 'amem-tzl-'));
    await fs.mkdir(path.join(vault, 'lessons'));
    const rec = (created: string) => `---\namv: 1\nid: les_01M9HYSNPHABF18HSGZR9Y7X2${created.endsWith('08:00') && !created.includes('-08') ? '8' : '9'}\nkind: lesson\ntitle: t\nstatus: active\nscope: global\nsource: { agent: a, host: h }\ncreated: ${created}\n---\nx\n`;
    await fs.writeFile(path.join(vault, 'lessons', 'a.md'), rec('2026-12-14T13:30:00+08:00'));
    await fs.writeFile(path.join(vault, 'lessons', 'b.md'), rec('2026-12-13T21:30:00-08:00'));
    const issues = await lint({ vault, timezone: 'Asia/Taipei' });
    expect(issues.filter((i) => /not in vault timezone/.test(i.msg)).map((i) => i.path)).toEqual(['lessons/b.md']);
  });
});
