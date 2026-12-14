import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.js';
import { remember } from '../src/core/records.js';
import { search, similarity, tokenize } from '../src/core/search.js';

function setup(): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-s-'));
  mkdirSync(path.join(root, 'vault'));
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'h', agent: 'codex', file: null };
}

describe('search', () => {
  it('tokenizes CJK into unigrams + bigrams and ASCII into words', () => {
    expect(tokenize('缓存击穿 demo-app qmd.js')).toEqual(['缓', '缓存', '存', '存击', '击', '击穿', '穿', 'demo-app', 'qmd.js']);
  });

  it('finds non-contiguous Chinese, ranks title matches, filters status and kind', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: 'Redis 缓存并发击穿', body: '先检查热点键过期时间和互斥锁配置。' });
    await remember(cfg, { kind: 'lesson', title: 'SQLite 并发写入超时', body: '写冲突频繁时先启用 WAL 模式。' });
    const old = await remember(cfg, { kind: 'decision', title: '击穿时重启缓存', body: '旧做法', force: true });
    await remember(cfg, { kind: 'decision', title: '击穿时先加互斥锁', body: '新做法', supersedes: [old.meta.id], force: true });

    const hits = await search(cfg, { text: '缓存击穿' });
    expect(hits[0].id).toBe(a.meta.id);
    expect(hits.map((h) => h.id)).not.toContain(old.meta.id);
    expect((await search(cfg, { text: '缓存击穿', all: true })).map((h) => h.id)).toContain(old.meta.id);
    expect((await search(cfg, { text: '击穿', kinds: ['decision'] })).map((h) => h.title)).toEqual(['击穿时先加互斥锁']);
    expect((await search(cfg, { text: 'sqlite' }))[0].title).toBe('SQLite 并发写入超时');
    expect(hits[0].snippet).toBe('先检查热点键过期时间和互斥锁配置。');
  });

  it('flags near-duplicates on write unless forced', async () => {
    const cfg = setup();
    await remember(cfg, { kind: 'lesson', title: 'Windows 下 qmd 要绕过 npm shim', body: '用 node 直接运行 qmd.js。' });
    await expect(remember(cfg, { kind: 'lesson', title: 'Windows 下 qmd 需要绕过 npm shim', body: '直接用 node 运行 qmd.js。' })).rejects.toThrow(/possible duplicates/);
    await expect(remember(cfg, { kind: 'lesson', title: 'Windows 下 qmd 需要绕过 npm shim', body: '直接用 node 运行 qmd.js。', force: true })).resolves.toBeTruthy();
    expect(similarity('完全无关的内容', 'qmd shim')).toBe(0);
  });
});
