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
    expect(tokenize('aliapi/gpt-6.2-sol PyQt5/Python3.10 Views/MainWindow.xaml.cs')).toEqual(
      expect.arrayContaining(['aliapi/gpt-6.2-sol', 'aliapi', 'gpt-6.2-sol', 'pyqt5/python3.10', 'pyqt5', 'python3.10', 'views/mainwindow.xaml.cs', 'mainwindow.xaml.cs']),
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

  it('rejects irrelevant unspaced Chinese and bilingual queries while preserving short and conversational recall', async () => {
    const cfg = setup();
    // Realistic multi-topic vault records containing common terms that trigger incidental collisions
    const probe = await remember(cfg, {
      kind: 'lesson',
      title: '05–08 无料预检探针回归与停机开关',
      body: '四路探针回归覆盖 ON/OFF 切换与空盘帧排查，确认无料直接放行。',
      projects: ['Vision-A'],
    });
    await remember(cfg, {
      kind: 'lesson',
      title: '模型导出生命周期与匹配返回规范',
      body: '导出前校验生命周期，无结果时按标准匹配返回空值并记录排查日志。',
      projects: ['Vision-A'],
    });
    await remember(cfg, {
      kind: 'lesson',
      title: '小游戏开发避坑：禁止拷重框架源码',
      body: '外部小游戏先核协议与重依赖，重框架（如 p5.js、React）禁止拷源码、只提炼规则原生重写；前端动作统一调用接口并核查座位表重算逻辑，触屏禁用误触事件。',
      projects: ['Games'],
    });
    await remember(cfg, {
      kind: 'lesson',
      title: 'ORT CUDA 默认开 TF32 严格对照失败',
      body: 'CUDA EP 默认 use_tf32=1 会导致严格对照失败，缓存循环可复现。',
      projects: ['Vision-A'],
    });
    await remember(cfg, {
      kind: 'fact',
      title: '记录图谱 related 链接与缓存口径',
      body: '通过 related 字段维护记录图谱，记录 cache 目录位置并说明统计口径是实测还是推算，避免重复发在线稿。',
      verified_at: '2026-12-20',
    });
    const mutagen = await remember(cfg, {
      kind: 'fact',
      title: 'Mutagen 同步冲突与双网卡排查',
      body: '热重载与双网卡重连时核查 Mutagen 同步状态，删除临时文件进回收站。',
      verified_at: '2026-12-20',
    });
    const handoff = await remember(cfg, {
      kind: 'journal',
      title: '知识库学习资料整理：4 本入库 raw/LLM',
      body: '续 DeepSeek harness 会话整理知识库学习资料并完成第二批入库。',
      projects: ['Knowledge'],
    });
    // Add background docs so corpus size reflects multi-topic IDF distribution
    for (let i = 0; i < 16; i++) {
      await remember(cfg, {
        kind: 'fact',
        title: `HALCON 算子标定条目 ${i}`,
        body: `工业视觉标定记录 ${i}，含 onnxslim 导出参数。`,
        verified_at: '2026-12-20',
        force: true,
      });
    }

    // 1) Irrelevant unspaced Chinese sentences (single incidental bigram: 标准 / 还是 / 不发)
    expect(await search(cfg, { text: '古典吉他换尼龙弦调标准音' })).toEqual([]);
    expect(await search(cfg, { text: '番茄炒蛋先炒蛋还是先炒番茄' })).toEqual([]);
    expect(await search(cfg, { text: '红烧肉怎么炒糖色不发苦' })).toEqual([]);

    // 2) Irrelevant multi-term bilingual / English queries (compound sub-part leakage, missing tech stack, passing body mention)
    expect(await search(cfg, { text: 'Django ORM select_related prefetch_related 区别' })).toEqual([]);
    expect(await search(cfg, { text: 'Kubernetes Pod CrashLoopBackOff 容器探针排查' })).toEqual([]);
    expect(await search(cfg, { text: 'Rust borrow checker lifetime 生命周期借用检查' })).toEqual([]);
    expect(await search(cfg, { text: 'Excel XLOOKUP 跨表匹配返回 NA' })).toEqual([]);
    expect(await search(cfg, { text: 'Flutter StatefulWidget 生命周期' })).toEqual([]);
    expect(await search(cfg, { text: 'React useEffect 依赖数组死循环', projectId: 'Games' })).toEqual([]);
    expect(await search(cfg, { text: 'GraphQL Apollo Client cache normalization' })).toEqual([]);

    // 3) Short genuine single-word & 2-3 char Chinese lookups must keep high recall
    expect((await search(cfg, { text: 'HALCON' })).length).toBeGreaterThan(0);
    expect((await search(cfg, { text: 'Mutagen' }))[0].id).toBe(mutagen.meta.id);
    expect((await search(cfg, { text: 'onnxslim' })).length).toBeGreaterThan(0);
    expect((await search(cfg, { text: '空盘' }))[0].id).toBe(probe.meta.id);
    expect((await search(cfg, { text: '回收站' }))[0].id).toBe(mutagen.meta.id);
    expect((await search(cfg, { text: '热重载' }))[0].id).toBe(mutagen.meta.id);
    expect((await search(cfg, { text: '双网卡' }))[0].id).toBe(mutagen.meta.id);

    // 4) Boundary genuine queries: all-part compound match (05-08 -> 05–08), short paraphrase, long conversational handoff
    expect((await search(cfg, { text: '05-08 无料预检 探针' }))[0].id).toBe(probe.meta.id);
    expect((await search(cfg, { text: 'Mutagen 同步 卡顿' }))[0].id).toBe(mutagen.meta.id);
    expect((await search(cfg, { text: '你看下DeepSeek harness里面，刚才关于知识库学习资料整理与下载的对话，你接着后面做下去' }))[0].id).toBe(handoff.meta.id);
  });

  it('keeps lexical recall working in homogeneous vaults where most terms appear in every document', async () => {
    const cfg = setup();
    const first = await remember(cfg, { kind: 'lesson', title: '共享主题条目 0', body: '共享主题用于批量链接测试。', force: true });
    for (let i = 1; i < 25; i++) {
      await remember(cfg, { kind: 'lesson', title: `共享主题条目 ${i}`, body: '共享主题用于批量链接测试。', force: true });
    }
    const hits = await search(cfg, { text: '共享主题条目 99\n共享主题用于批量链接测试。', limit: 30 });
    expect(hits.length).toBe(25);
    expect(hits.some((h) => h.id === first.meta.id)).toBe(true);
  });

  it('recalls slash-prefixed dotted IDs, 1-char compound segments, and rare title entities under paraphrased Chinese', async () => {
    const cfg = setup();
    const codex = await remember(cfg, {
      kind: 'preference',
      title: 'Codex 可派：默认 aliapi/gpt-6.2-sol，复杂用 aliapi/gpt-6.3-astra',
      body: '派发任务填完整模型 ID。',
    });
    const pyqt = await remember(cfg, {
      kind: 'decision',
      title: '桌面端维持 PyQt5/Python3.10',
      body: '与现有构建链保持一致，不升级到 PyQt6。',
    });
    const arch = await remember(cfg, {
      kind: 'journal',
      title: '检索并入取代链标题与否决项记录',
      body: '否决向量库与常驻服务（违反 C1–C3 约束）。',
      projects: ['Mem'],
    });
    const tailscale = await remember(cfg, {
      kind: 'lesson',
      title: 'Tailscale 经 DERP 可达不等于直连',
      body: '断线先对齐本机与对端日志。',
    });
    const trtexec = await remember(cfg, {
      kind: 'lesson',
      title: 'Native 冷建引擎崩溃时用 trtexec 建缓存',
      body: '先在目标显卡生成 plan 文件再交给推理进程加载。',
    });
    const ocr = await remember(cfg, {
      kind: 'fact',
      title: 'PP-OCRv6 ONNX 导出与 TRT 规格',
      body: '识别导出使用静态宽高输入。',
      verified_at: '2026-12-20',
    });
    // Background records so rare-entity df threshold reflects a multi-topic vault
    for (let i = 0; i < 20; i++) {
      await remember(cfg, {
        kind: 'fact',
        title: `背景记录 ${i}`,
        body: `普通视觉部署笔记 ${i}，含 300 毫秒超时与策略说明。`,
        verified_at: '2026-12-20',
        force: true,
      });
    }

    // Slash-prefixed dotted IDs & 1-char segments (C1-C3 -> C1–C3)
    expect((await search(cfg, { text: 'gpt-6.2-sol 模型 派发' }))[0].id).toBe(codex.meta.id);
    expect((await search(cfg, { text: 'gpt-6.3-astra 模型 派发' }))[0].id).toBe(codex.meta.id);
    expect((await search(cfg, { text: 'gpt-6.2-sol 派发子任务怎么填' }))[0].id).toBe(codex.meta.id);
    expect((await search(cfg, { text: 'PyQt5 Python3.10 桌面界面版本要求' }))[0].id).toBe(pyqt.meta.id);
    expect((await search(cfg, { text: 'C1-C3 架构 约束' })).map((h) => h.id)).toContain(arch.meta.id);

    // Rare title-entity anchors stay findable even when Chinese symptom words are paraphrased
    expect((await search(cfg, { text: 'Tailscale 跨网段打洞失败只能中转' }))[0].id).toBe(tailscale.meta.id);
    expect((await search(cfg, { text: 'trtexec 离线预生成序列化推理文件' }))[0].id).toBe(trtexec.meta.id);
    expect((await search(cfg, { text: 'PP-OCRv6 检测框裁切问题' }))[0].id).toBe(ocr.meta.id);

    // Pure-digit body hits still must not bypass the coverage gate
    expect(await search(cfg, { text: '沪深300指数基金定投止盈策略' })).toEqual([]);
  });
});
