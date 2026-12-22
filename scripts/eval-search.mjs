#!/usr/bin/env node
/** Offline retrieval evaluation. An explicit empty expected_ids array means the query should return no hits. */
import { readFileSync } from 'node:fs';
import { performance } from 'node:perf_hooks';
import { parseArgs } from 'node:util';
import { loadConfig } from '../dist/core/config.js';
import { search } from '../dist/core/search.js';
import { scanAll } from '../dist/core/vault.js';

const { values, positionals: [queryFile] } = parseArgs({
  allowPositionals: true,
  options: { vault: { type: 'string' }, json: { type: 'boolean' } },
});
if (!queryFile) {
  console.error('Usage: node scripts/eval-search.mjs <queries.json> [--vault DIR] [--json]');
  process.exit(1);
}
const cases = JSON.parse(readFileSync(queryFile, 'utf8').replace(/^\uFEFF/, ''));
const cfg = loadConfig({ vault: values.vault });
const all = await scanAll(cfg, { readOnlyCache: true });
const byId = new Map(all.map((r) => [r.meta.id, r]));
/** Follow the replacement chain, so a case stays valid after its target record is superseded. */
function current(id) {
  const seen = new Set();
  while (byId.get(id)?.meta.superseded_by && !seen.has(id)) {
    seen.add(id);
    id = byId.get(id).meta.superseded_by;
  }
  return id;
}
const rows = [];
const misses = [];
for (const c of cases) {
  if (!Array.isArray(c.expected_ids)) throw new Error(`missing expected_ids for ${c.query}`);
  const expected = new Set(c.expected_ids.map(current));
  const forbidden = new Set(c.forbidden_ids ?? []);
  const t0 = performance.now();
  const hits = await search(cfg, { text: c.query, projectId: c.project, kinds: c.kinds, limit: 8 }, all);
  const ms = performance.now() - t0;
  const ids = hits.map((h) => h.id);
  const rank = ids.findIndex((id) => expected.has(id)) + 1;
  const bad = ids.filter((id) => forbidden.has(id));
  const recall = (k) => ids.slice(0, k).filter((id) => expected.has(id)).length / expected.size;
  const category = c.category ?? 'general';
  rows.push({ category, ms, negative: !expected.size, empty: !ids.length, bad: bad.length > 0,
    ...(expected.size && { r3: recall(3), r8: recall(8), rr: rank ? 1 / rank : 0 }) });
  if ((expected.size ? !rank || rank > 3 || recall(8) < 1 : ids.length) || bad.length) {
    misses.push({ category, query: c.query, expected: [...expected], top3: ids.slice(0, 3), forbidden_hit: bad });
  }
}

const mean = (xs, key, scale = 1) => xs.length
  ? Number((scale * xs.reduce((sum, x) => sum + Number(x[key]), 0) / xs.length).toFixed(3)) : null;
function metrics(group) {
  const positive = group.filter((r) => !r.negative);
  const negative = group.filter((r) => r.negative);
  return {
    n: group.length, positives: positive.length, negatives: negative.length,
    recallAt3: mean(positive, 'r3', 100), recallAt8: mean(positive, 'r8', 100), mrr: mean(positive, 'rr'),
    correctEmptyRate: mean(negative, 'empty', 100), contaminationAt8: mean(group, 'bad', 100),
  };
}
const times = rows.map((r) => r.ms).sort((a, b) => a - b);
const report = {
  vault: cfg.vault, records: all.length, queries: cases.length, ...metrics(rows),
  avgMs: mean(rows, 'ms'), p95Ms: Number((times[Math.ceil(times.length * 0.95) - 1] ?? 0).toFixed(2)),
  byCategory: Object.fromEntries(Object.entries(Object.groupBy(rows, (r) => r.category)).map(([k, group]) => [k, metrics(group)])),
  misses,
};
const describe = (m) => [
  m.positives && `positives=${m.positives} Recall@3=${m.recallAt3}% Recall@8=${m.recallAt8}% MRR=${m.mrr}`,
  m.negatives && `negatives=${m.negatives} correct empty=${m.correctEmptyRate}%`,
  `Contam@8=${m.contaminationAt8}%`,
].filter(Boolean).join(' | ');
if (values.json) console.log(JSON.stringify(report, null, 2));
else {
  console.log(`amem search eval | queries=${report.queries} | vault_records=${report.records}`);
  console.log(`  ${describe(report)}`);
  console.log(`  Latency: avg ${report.avgMs} ms | p95 ${report.p95Ms} ms`);
  for (const [k, m] of Object.entries(report.byCategory)) console.log(`  [${k}] ${describe(m)}`);
  for (const m of misses) console.log(`  - ${JSON.stringify(m)}`);
}
