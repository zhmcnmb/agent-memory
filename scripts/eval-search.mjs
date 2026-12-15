#!/usr/bin/env node
/**
 * Offline bilingual search recall benchmark for amem (read-only, zero LLM).
 * Usage: node scripts/eval-search.mjs <queries.json> [--vault DIR]
 */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { loadConfig } from '../dist/core/config.js';
import { search } from '../dist/core/search.js';
import { scanAll } from '../dist/core/vault.js';

const args = process.argv.slice(2);
const jsonFlag = args.includes('--json');
const vIdx = args.indexOf('--vault');
const vaultOverride = vIdx >= 0 ? args[vIdx + 1] : undefined;
const queryFile = args.find((a, i) => !a.startsWith('--') && (vIdx < 0 || i !== vIdx + 1));
if (!queryFile) {
  console.error('Usage: node scripts/eval-search.mjs <queries.json> [--vault DIR] [--json]');
  process.exit(1);
}

const cases = JSON.parse(readFileSync(queryFile, 'utf8').replace(/^\uFEFF/, ''));
const cfg = loadConfig(vaultOverride ? { vault: vaultOverride } : {});
const all = await scanAll(cfg, { readOnlyCache: true });

let r3 = 0, r8 = 0, mrrSum = 0, contam = 0;
const times = [];
const byCat = new Map();
const misses = [];

for (const c of cases) {
  const t0 = performance.now();
  const hits = await search(cfg, { text: c.query, projectId: c.project, kinds: c.kinds, limit: 8 }, all);
  const ms = performance.now() - t0;
  times.push(ms);
  const ids = hits.map((h) => h.id);
  const expected = c.expected_ids ?? [];
  const forbidden = new Set(c.forbidden_ids ?? []);
  const hit3 = expected.some((id) => ids.slice(0, 3).includes(id));
  const hit8 = expected.some((id) => ids.slice(0, 8).includes(id));
  let rr = 0;
  for (let i = 0; i < ids.length; i++) {
    if (expected.includes(ids[i])) {
      rr = 1 / (i + 1);
      break;
    }
  }
  const bad = ids.slice(0, 5).some((id) => forbidden.has(id));
  if (hit3) r3++;
  if (hit8) r8++;
  mrrSum += rr;
  if (bad) contam++;

  const cat = c.category ?? 'general';
  const s = byCat.get(cat) ?? { n: 0, r3: 0, r8: 0, mrr: 0 };
  s.n++;
  if (hit3) s.r3++;
  if (hit8) s.r8++;
  s.mrr += rr;
  byCat.set(cat, s);

  if (!hit3 || bad) {
    misses.push({
      category: cat,
      query: c.query,
      expected,
      top3: hits.slice(0, 3).map((h) => `${h.id}(${h.score.toFixed(2)})`),
      ...(bad && { forbidden_hit: ids.slice(0, 5).filter((id) => forbidden.has(id)) }),
    });
  }
}

times.sort((a, b) => a - b);
const p95 = times[Math.min(times.length - 1, Math.floor(times.length * 0.95))] ?? 0;
const avg = times.reduce((a, b) => a + b, 0) / (times.length || 1);
const n = cases.length || 1;
const report = {
  vault: cfg.vault,
  records: all.length,
  queries: cases.length,
  recallAt3: Number(((r3 / n) * 100).toFixed(1)),
  recallAt8: Number(((r8 / n) * 100).toFixed(1)),
  mrr: Number((mrrSum / n).toFixed(3)),
  contaminationAt5: Number(((contam / n) * 100).toFixed(1)),
  avgMs: Number(avg.toFixed(2)),
  p95Ms: Number(p95.toFixed(2)),
  byCategory: Object.fromEntries(
    [...byCat.entries()].map(([k, s]) => [k, { n: s.n, recallAt3: Number(((s.r3 / s.n) * 100).toFixed(1)), recallAt8: Number(((s.r8 / s.n) * 100).toFixed(1)), mrr: Number((s.mrr / s.n).toFixed(3)) }]),
  ),
  misses,
};

if (jsonFlag) {
  console.log(JSON.stringify(report, null, 2));
} else {
  console.log(`amem search eval | queries=${report.queries} | vault_records=${report.records}`);
  console.log(`  Recall@3: ${report.recallAt3}% (${r3}/${cases.length})`);
  console.log(`  Recall@8: ${report.recallAt8}% (${r8}/${cases.length})`);
  console.log(`  MRR     : ${report.mrr}`);
  console.log(`  Contam@5: ${report.contaminationAt5}% (${contam}/${cases.length})`);
  console.log(`  Latency : avg ${report.avgMs} ms | p95 ${report.p95Ms} ms`);
  for (const [k, s] of Object.entries(report.byCategory)) {
    console.log(`  [${k}] n=${s.n} R@3=${s.recallAt3}% R@8=${s.recallAt8}% MRR=${s.mrr}`);
  }
  if (misses.length) {
    console.log(`Misses / Contam (${misses.length}):`);
    for (const m of misses) console.log(`  - [${m.category}] "${m.query}" expected=${m.expected.join(',')} got=${m.top3.join(', ')}`);
  }
}
