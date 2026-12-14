import type { Config } from './config.js';
import { buildGraph, type Edge } from './links.js';
import { isExpired, isStale, today, type Kind, type MemRecord } from './model.js';
import { scanAll } from './vault.js';

/**
 * Built-in BM25 over the vault. CJK runs become unigrams + bigrams, so "缓存击穿" finds "缓存并发击穿";
 * ASCII becomes lowercase words. Rebuilt per call from frontmatter + bodies.
 * shortcut: full rescan each query, fine up to a few thousand notes; add an mtime-keyed cache or the qmd backend beyond that.
 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const CJK_CHAR = /^[\u3400-\u9fff\uf900-\ufaff]$/;

export function tokenize(text: string): string[] {
  const t = text.toLowerCase();
  const out: string[] = [];
  for (const run of t.match(CJK) ?? []) {
    for (let i = 0; i < run.length; i++) {
      out.push(run[i]);
      if (i + 1 < run.length) out.push(run.slice(i, i + 2));
    }
  }
  for (const w of t.replace(CJK, ' ').match(/[a-z0-9][a-z0-9_.+#-]*[a-z0-9+#]|[a-z0-9]/g) ?? []) if (w.length > 1 || /\d/.test(w)) out.push(w);
  return out;
}

export interface Query {
  text: string;
  kinds?: Kind[];
  projectId?: string | null;
  /** include superseded/archived/private bodies; default false */
  all?: boolean;
  limit?: number;
  /** attach the linked records (1 hop, both directions) of the top 3 hits */
  expand?: boolean;
}

export interface Hit {
  id: string;
  kind: Kind;
  title: string;
  status: string;
  path: string;
  score: number;
  snippet: string;
  projects?: string[];
  reuse_rule?: string;
  /** past valid_until (only with all) */
  expired?: true;
  /** fact not re-verified for 90 days: check before relying on it */
  stale?: true;
  verified_at?: string;
  linked?: Edge[];
}

const CONF: Record<string, number> = { verified: 1, inferred: 0.75, unverified: 0.5 };
const K1 = 1.2, B = 0.75;

function docText(r: MemRecord): string {
  const m = r.meta;
  // title weighs 3x, tags/applies_to 2x
  const head = [m.title, m.title, m.title, ...(m.tags ?? []), ...(m.tags ?? []), m.applies_to ?? '', m.applies_to ?? ''].join(' ');
  return `${head} ${m.private ? '' : r.body}`;
}

function snippet(r: MemRecord, qTokens: Set<string>): string {
  if (r.meta.private) return '';
  const lines = r.body.split('\n').filter((l) => l.trim());
  const best = lines.find((l) => tokenize(l).some((t) => t.length > 1 && qTokens.has(t))) ?? lines[0] ?? '';
  return best.length > 160 ? best.slice(0, 157) + '…' : best;
}

export async function search(cfg: Config, q: Query, all?: MemRecord[]): Promise<Hit[]> {
  const qTokens = [...new Set(tokenize(q.text))];
  if (!qTokens.length) return [];
  const pool = all ?? (await scanAll(cfg));
  const d0 = today();
  const records = pool.filter(
    (r) =>
      r.meta.kind !== 'project' &&
      (q.all || (r.meta.status !== 'superseded' && r.meta.status !== 'archived' && !isExpired(r.meta, d0))) &&
      (!q.kinds?.length || q.kinds.includes(r.meta.kind)),
  );
  const docs = records.map((r) => {
    const toks = tokenize(docText(r));
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { r, tf, len: toks.length };
  });
  const N = docs.length || 1;
  const avg = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const df = new Map<string, number>();
  for (const t of qTokens) df.set(t, docs.filter((d) => d.tf.has(t)).length);
  const qSet = new Set(qTokens);
  const hits: Hit[] = [];
  for (const d of docs) {
    let s = 0;
    for (const t of qTokens) {
      const f = d.tf.get(t);
      if (!f) continue;
      const idf = Math.log(1 + (N - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
      // single CJK characters only break ties; bigrams and words carry the match
      const w = CJK_CHAR.test(t) ? 0.2 : 1;
      s += (w * idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / avg));
    }
    if (s <= 0) continue;
    const m = d.r.meta;
    s *= CONF[m.confidence ?? 'verified'] ?? 1;
    if (m.status === 'proposed') s *= 0.5;
    if (q.projectId && m.projects?.includes(q.projectId)) s *= 1.5;
    hits.push({
      id: m.id,
      kind: m.kind,
      title: m.title,
      status: m.status,
      path: d.r.path,
      score: Math.round(s * 1000) / 1000,
      snippet: snippet(d.r, qSet),
      ...(m.projects?.length && { projects: m.projects }),
      ...(m.reuse_rule && { reuse_rule: m.reuse_rule }),
      ...(isExpired(m, d0) && { expired: true as const }),
      ...(isStale(m, d0) && { stale: true as const, verified_at: m.verified_at }),
    });
  }
  const top = hits.sort((a, b) => b.score - a.score).slice(0, q.limit ?? 10);
  if (q.expand) {
    const g = buildGraph(pool);
    for (const h of top.slice(0, 3)) {
      const l = g.links(g.get(h.id)!);
      const linked = new Map<string, Edge>();
      for (const e of [...l.related, ...l.backlinks]) {
        const t = g.get(e.id);
        // same visibility as the hits themselves; nothing already listed
        if (e.status === 'active' && t && !isExpired(t.meta, d0) && !top.some((x) => x.id === e.id) && !linked.has(e.id)) linked.set(e.id, e);
      }
      if (linked.size) h.linked = [...linked.values()].slice(0, 6);
    }
  }
  return top;
}

/** Bigram/word Jaccard similarity, used to flag near-duplicates on write. */
export function similarity(a: string, b: string): number {
  const A = new Set(tokenize(a).filter((t) => t.length > 1)), Bs = new Set(tokenize(b).filter((t) => t.length > 1));
  if (!A.size || !Bs.size) return 0;
  let inter = 0;
  for (const t of A) if (Bs.has(t)) inter++;
  return inter / (A.size + Bs.size - inter);
}
