import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { Config } from '../src/core/config.js';
import { recall } from '../src/core/recall.js';
import { remember } from '../src/core/records.js';

describe('recall', () => {
  it('injects clear matches once per session, never restricted records, and ignores machine text', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-r-'));
    const cfg: Config = { vault: path.join(root, 'vault'), cache: path.join(root, 'cache'), host: 'h', agent: 'pi', file: null };
    mkdirSync(cfg.vault);
    // filler gives the target terms a real idf
    for (let i = 0; i < 40; i++) await remember(cfg, { kind: 'lesson', title: `填充记录 ${i} 普通内容`, body: `第 ${i} 条无关说明。`, force: true });
    const hit = await remember(cfg, { kind: 'lesson', title: 'Camera05 曝光阈值 ExposureLimit 调整', body: 'Camera05 曝光阈值 ExposureLimit 先查空盘帧。\n第二行', force: true });
    await remember(cfg, { kind: 'lesson', title: 'Camera05 曝光阈值 ExposureLimit 仅给 claude', body: 'Camera05 曝光阈值 ExposureLimit。', agents: ['claude'], force: true });
    const seen = new Set<string>();
    const ask = (prompt: string) => recall(cfg, { prompt, cwd: root, env: {}, seen });

    const first = await ask('/plan Camera05 曝光阈值 ExposureLimit 怎么调');
    expect(first.ids).toEqual([hit.meta.id]);
    expect(first.text.split('\n')).toEqual([expect.stringContaining('<amem-recall'), expect.any(String), `- ${hit.meta.id} Camera05 曝光阈值 ExposureLimit 调整`, '</amem-recall>']);
    expect((await ask('Camera05 曝光阈值 ExposureLimit 怎么调')).ids).toEqual([]);
    seen.clear();
    expect((await ask('/home/x/Camera05/ExposureLimit.ts 曝光阈值')).ids).toEqual([hit.meta.id]);
    seen.clear();
    expect((await ask('<task-notification>Camera05 曝光阈值 ExposureLimit</task-notification>')).ids).toEqual([]);
  });
});
