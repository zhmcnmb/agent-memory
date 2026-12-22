import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.js';
import { remember } from '../src/core/records.js';
import { hasPolarityConflict, search, similarity, tokenize } from '../src/core/search.js';

function setup(): Config {
  const root = mkdtempSync(path.join(os.tmpdir(), 'amem-s-'));
  mkdirSync(path.join(root, 'vault'));
  return { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'h', agent: 'codex', file: null };
}

describe('search', () => {
  it('tokenizes CJK into unigrams + bigrams and ASCII into compound tokens + sub-parts', () => {
    expect(tokenize('缓存击穿 demo-app qmd.js')).toEqual(['缓', '缓存', '存', '存击', '击', '击穿', '穿', 'demo-app', 'demo', 'app', 'qmd.js', 'qmd', 'js']);
    expect(tokenize('sub_server.py Camera08 amem_journal_add parseConfigHeader')).toEqual(
      expect.arrayContaining(['sub_server.py', 'sub_server', 'sub', 'server', 'py', 'camera08', 'camera', '08', 'amem_journal_add', 'journal_add', 'journal', 'add', 'parseconfigheader', 'parse', 'config', 'header']),
    );
  });

  it('finds non-contiguous Chinese, compound identifiers, ranks title matches, filters status and kind', async () => {
    const cfg = setup();
    const a = await remember(cfg, { kind: 'lesson', title: 'Redis 缓存并发击穿', body: '先检查热点键过期时间和互斥锁配置。' });
    await remember(cfg, { kind: 'lesson', title: 'SQLite 并发写入超时', body: '写冲突频繁时先启用 WAL 模式。' });
    const c = await remember(cfg, { kind: 'fact', title: '订阅同步脚本 sub_server.py 与 Camera08 探针', body: '调用 amem_journal_add 写记录，parseConfigHeader 负责校验。', verified_at: '2026-12-15' });
    const old = await remember(cfg, { kind: 'decision', title: '击穿时重启缓存', body: '旧做法', force: true });
    await remember(cfg, { kind: 'decision', title: '击穿时先加互斥锁', body: '新做法', supersedes: [old.meta.id], force: true });

    const hits = await search(cfg, { text: '缓存击穿' });
    expect(hits[0].id).toBe(a.meta.id);
    expect(hits.map((h) => h.id)).not.toContain(old.meta.id);
    expect((await search(cfg, { text: '缓存击穿', all: true })).map((h) => h.id)).toContain(old.meta.id);
    expect((await search(cfg, { text: '击穿', kinds: ['decision'] })).map((h) => h.title)).toEqual(['击穿时先加互斥锁']);
    expect((await search(cfg, { text: 'sqlite' }))[0].title).toBe('SQLite 并发写入超时');
    expect(hits[0].snippet).toBe('先检查热点键过期时间和互斥锁配置。');
    // compound identifier recall
    expect((await search(cfg, { text: 'sub_server' }))[0].id).toBe(c.meta.id);
    expect((await search(cfg, { text: 'Camera' }))[0].id).toBe(c.meta.id);
    expect((await search(cfg, { text: 'journal_add' }))[0].id).toBe(c.meta.id);
    expect((await search(cfg, { text: 'config' }))[0].id).toBe(c.meta.id);
  });

  it('rejects unrelated Chinese queries instead of returning single-char or accidental single-bigram noise', async () => {
    const cfg = setup();
    await remember(cfg, { kind: 'lesson', title: '计算评估耗时与低延迟参数修改', body: '修改参数时不要用片面指标，超时要重算。' });
    // single CJK chars (低/算/片) and one generic bigram (计算) exist, but 3-clause nonsense query must yield []
    expect(await search(cfg, { text: '量子计算 低温超导 芯片' })).toEqual([]);
    // short non-contiguous Chinese query matching every char still works
    expect((await search(cfg, { text: '改参' })).length).toBe(1);
  });

  it('does not confuse extensions with filenames or overlapping bigrams with distinct clues', async () => {
    const cfg = setup();
    await remember(cfg, { kind: 'lesson', title: '状态通知', body: '执行 launcher.js 出现报错。' });
    await remember(cfg, { kind: 'lesson', title: '工具报错', body: 'helper.cmd 修复 agy 报错。' });
    expect(await search(cfg, { text: '状态栏 agy-powerline statusline.js' })).toEqual([]);
    expect(await search(cfg, { text: 'agy statusline 报错 powerline statusline.cmd' })).toEqual([]);
    expect((await search(cfg, { text: 'helper.cmd 工具报错' }))[0].title).toBe('工具报错');
    await remember(cfg, { kind: 'lesson', title: '异常检测模型', body: '异常检测与判断' });
    const r = await remember(cfg, { kind: 'lesson', title: '空盘无料', body: '异常对比' });
    expect((await search(cfg, { text: '无料 有无料 判断 NG 异常检测 对比' }))[0].id).toBe(r.meta.id);
    // multi-dot filenames in path-qualified docs, dotted code symbols, and repeated-clause core terms still match
    const multiDot = await remember(cfg, { kind: 'lesson', title: 'WPF 界面异常', body: 'Views/MainWindow.xaml.cs 绑定报错。' });
    const cuda = await remember(cfg, { kind: 'lesson', title: 'CUDA 显存 OOM 排查', body: '推理时显存不足导致 OOM。' });
    const solo = await remember(cfg, { kind: 'lesson', title: '空盘无料策略', body: '工位空盘无料直接放行。' });
    expect((await search(cfg, { text: 'MainWindow.xaml.cs 报错' }))[0].id).toBe(multiDot.meta.id);
    expect(await search(cfg, { text: 'OtherWindow.xaml.cs 报错' })).toEqual([]);
    expect((await search(cfg, { text: 'torch.cuda OOM' }))[0].id).toBe(cuda.meta.id);
    expect((await search(cfg, { text: '无料 有无料 判断 NG 未知词' })).map((h) => h.id)).toContain(solo.meta.id);
  });

  it('flags near-duplicates on write unless forced, catches exact titles, and keeps Camera05/08 distinct', async () => {
    const cfg = setup();
    await remember(cfg, { kind: 'lesson', title: 'Windows 下 qmd 要绕过 npm shim', body: '用 node 直接运行 qmd.js。' });
    await expect(remember(cfg, { kind: 'lesson', title: 'Windows 下 qmd 需要绕过 npm shim', body: '直接用 node 运行 qmd.js。' })).rejects.toThrow(/possible duplicates/);
    await expect(remember(cfg, { kind: 'lesson', title: 'Windows 下 qmd 需要绕过 npm shim', body: '直接用 node 运行 qmd.js。', force: true })).resolves.toBeTruthy();
    // Tier-0 exact normalized title match even with reworded body and different knowledge kind
    await expect(remember(cfg, { kind: 'decision', title: 'Windows 下 qmd 要绕过 npm shim！', body: '完全不同的正文描述。' })).rejects.toThrow(/possible duplicates/);
    expect(similarity('完全无关的内容', 'qmd shim')).toBe(0);
    // distinct camera identifiers stay distinct under similarity()
    expect(similarity('Camera05 阈值 0.035', 'Camera08 阈值 0.040')).toBeLessThan(0.5);
    // polarity / number / opposite guard avoids false duplicate blocks
    expect(hasPolarityConflict('不上传到云盘', '上传到云盘')).toBe(true);
    expect(hasPolarityConflict('Camera05 阈值设为 0.035', 'Camera05 阈值设为 0.030')).toBe(true);
    expect(hasPolarityConflict('训练默认开启 AMP 混合精度', '训练默认关闭 AMP 混合精度')).toBe(true);
    expect(hasPolarityConflict('Windows 下执行脚本要设编码', 'Linux 下执行脚本要设编码')).toBe(true);
    expect(hasPolarityConflict('Windows 下 qmd 要绕过 npm shim', 'Windows 下 qmd 需要绕过 npm shim')).toBe(false);
    await remember(cfg, { kind: 'lesson', title: '训练默认开启 AMP 混合精度', body: '使用 Dinomaly2 训练时默认开启 AMP。' });
    await expect(remember(cfg, { kind: 'lesson', title: '训练默认关闭 AMP 混合精度', body: '使用 Dinomaly2 训练时默认关闭 AMP。' })).resolves.toBeTruthy();
  });

  it('matches and boosts records by query-mentioned project id parts and card aliases', async () => {
    const cfg = setup();
    await remember(cfg, { kind: 'project', title: 'Alpha-LED', body: '', extra: { aliases: ['阿尔法'] } });
    await remember(cfg, { kind: 'project', title: 'Beta-App', body: '' });
    const alpha = await remember(cfg, { kind: 'lesson', title: '参数命名规范要直白', body: '界面参数用中文全称。', projects: ['Alpha-LED'] });
    await remember(cfg, { kind: 'lesson', title: '通用参数命名规范校验', body: '所有字段按规范检查。', projects: ['Beta-App'], force: true });
    // even when cwd projectId is Beta-App, explicitly naming Alpha or 阿尔法 boosts Alpha-LED to #1
    expect((await search(cfg, { text: 'Alpha 参数命名 规范', projectId: 'Beta-App' }))[0].id).toBe(alpha.meta.id);
    expect((await search(cfg, { text: '阿尔法 参数命名 规范', projectId: 'Beta-App' }))[0].id).toBe(alpha.meta.id);
  });

  it('finds the current record by the topic words of the records it replaced, but never through a private one', async () => {
    const cfg = setup();
    const plan = await remember(cfg, { kind: 'journal', title: 'PvZ 性能方案待确认', body: '- 做了：写方案', projects: ['games'] });
    const mid = await remember(cfg, { kind: 'journal', title: '统一引擎上线', body: '- 做了：切换', projects: ['games'], supersedes: [plan.meta.id] });
    const tip = await remember(cfg, { kind: 'journal', title: '草皮与图标修复完成', body: '- 做了：修贴图', projects: ['games'], supersedes: [mid.meta.id] });
    expect((await search(cfg, { text: 'PvZ 性能方案' })).map((h) => h.id)).toEqual([tip.meta.id]);

    const secret = await remember(cfg, { kind: 'fact', title: '薪资表 位置', body: '略', verified_at: '2026-12-15', private: true });
    await remember(cfg, { kind: 'fact', title: '文档目录说明', body: '见共享盘', verified_at: '2026-12-15', supersedes: [secret.meta.id], force: true, byHuman: true });
    expect(await search(cfg, { text: '薪资表' })).toEqual([]);
  });
});
