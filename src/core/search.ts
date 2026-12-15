import type { Config } from './config.js';
import { buildGraph, type Edge } from './links.js';
import { isExpired, isStale, today, type Kind, type MemRecord } from './model.js';
import { scanAll } from './vault.js';

/**
 * Built-in BM25 over the vault. CJK runs become unigrams + bigrams, so "缓存击穿" finds "缓存并发击穿";
 * ASCII identifiers emit both the full token and compound sub-parts (dots, slashes, underscores, hyphens,
 * camelCase, and alpha/digit boundaries) so "sub_server", "Camera", and "journal_add" find "sub_server.py",
 * "Camera08", and "amem_journal_add".
 */
const CJK = /[\u3400-\u9fff\uf900-\ufaff]+/g;
const CJK_CHAR = /^[\u3400-\u9fff\uf900-\ufaff]$/;
const CJK_TOKEN = /^[\u3400-\u9fff\uf900-\ufaff]{1,2}$/;
const ASCII_RUN = /[a-zA-Z0-9][a-zA-Z0-9_.+#/-]*[a-zA-Z0-9+#]|[a-zA-Z0-9]/g;
const CAMEL_DIGIT = /(?<=[a-z])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z]{2,})|(?<=[a-zA-Z])(?=\d)|(?<=\d)(?=[a-zA-Z])/;
// Only strip generic file extensions so dotted code symbols (torch.cuda, os.path) keep their right-hand token.
const FILE_EXT = new Set([
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'mts', 'cts', 'tsx', 'py', 'cs', 'csx', 'cpp', 'cc', 'cxx', 'h', 'hpp',
  'go', 'rs', 'java', 'kt', 'rb', 'php', 'sh', 'bash', 'ps1', 'bat', 'cmd', 'json', 'jsonc', 'yaml', 'yml',
  'toml', 'xml', 'ini', 'cfg', 'conf', 'md', 'txt', 'csv', 'tsv', 'log', 'sql', 'html', 'htm', 'css', 'scss',
  'svg', 'png', 'jpg', 'jpeg', 'bmp', 'webp', 'pdf', 'lock', 'sln', 'csproj', 'vcxproj',
]);
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function emitCompoundAscii(raw: string, out: string[]): void {
  const seen = new Set<string>();
  const add = (tok: string, minLen = 2) => {
    const t = tok.toLowerCase();
    if (!t || seen.has(t)) return;
    if (t.length >= minLen || (minLen === 1 && /\d/.test(t))) {
      seen.add(t);
      out.push(t);
    }
  };
  add(raw, raw.length === 1 ? 1 : 2);
  // dot/slash segments keep underscore/hyphen compounds intact (sub_server.py -> sub_server, py)
  const dotParts = raw.split(/[./]+/).filter(Boolean);
  for (const dp of dotParts) {
    add(dp);
    // underscore/hyphen segments + adjacent pairs (amem_journal_add -> amem, journal, add, amem_journal, journal_add)
    const segs = dp.split(/[_-]+/).filter(Boolean);
    if (segs.length >= 3) {
      for (let i = 0; i + 1 < segs.length; i++) add(`${segs[i]}_${segs[i + 1]}`);
    }
    for (const seg of segs) {
      add(seg);
      const sub = seg.split(CAMEL_DIGIT).filter(Boolean);
      if (sub.length > 1) for (const p of sub) add(p);
    }
  }
}

export function tokenize(text: string): string[] {
  const out: string[] = [];
  for (const run of text.match(CJK) ?? []) {
    for (let i = 0; i < run.length; i++) {
      out.push(run[i]);
      if (i + 1 < run.length) out.push(run.slice(i, i + 2));
    }
  }
  for (const w of text.replace(CJK, ' ').match(ASCII_RUN) ?? []) emitCompoundAscii(w, out);
  return out;
}

/** Whole-token + CJK-bigram tokenizer for duplicate similarity and prefix filtering (keeps Camera05 and Camera08 distinct). */
export function baseTokens(text: string): string[] {
  const t = text.toLowerCase();
  const out: string[] = [];
  for (const run of t.match(CJK) ?? []) {
    for (let i = 0; i + 1 < run.length; i++) out.push(run.slice(i, i + 2));
  }
  for (const w of t.replace(CJK, ' ').match(ASCII_RUN) ?? []) if (w.length > 1) out.push(w);
  return out;
}

const NEG_ZH = /[不没别勿未无非莫禁否]/g;
const NEG_EN = /\b(?:not|no|never|none|nothing|without|cannot|don't|dont|doesn't|doesnt|didn't|didnt|won't|wont|isn't|isnt|aren't|arent|can't|cant|shouldn't|shouldnt|forbid|disable|disabled|off)\b/gi;
const OPPOSITE_GROUPS: readonly (readonly (readonly string[])[])[] = [
  [['中文', '汉语', 'chinese'], ['英文', '英语', 'english'], ['日文', '日语', 'japanese'], ['韩文', '韩语', 'korean']],
  [['开启', '打开', '启用', '允许', 'enable', 'enabled', 'allow', 'always'], ['关闭', '禁用', '禁止', 'disable', 'disabled', 'forbid', 'never']],
  [['上传', 'upload', 'uploads'], ['下载', 'download', 'downloads']],
  [['添加', '增加', 'add'], ['删除', '移除', 'remove', 'delete']],
  [['前端', 'frontend'], ['后端', 'backend']],
  [['windows'], ['macos', 'mac'], ['linux']],
  [['true'], ['false']],
  [['fp32'], ['fp16', 'bf16', 'mixed', 'int8']],
  [['release'], ['debug']],
];

function extractNumbers(text: string): string[] {
  return [...new Set(text.match(/\d+(?:\.\d+)?/g) ?? [])].sort();
}

function negationParity(text: string): number {
  const zh = text.match(NEG_ZH)?.length ?? 0;
  const en = text.match(NEG_EN)?.length ?? 0;
  return (zh + en) % 2;
}

function oppositeSequence(text: string, group: readonly (readonly string[])[]): string {
  const lower = text.toLowerCase();
  const hits: { pos: number; cls: number }[] = [];
  for (let cls = 0; cls < group.length; cls++) {
    let best = -1;
    for (const term of group[cls]) {
      let idx = -1;
      if (/^[a-z0-9]+$/.test(term)) {
        const m = new RegExp(`(?<![a-z0-9])${escapeRegExp(term)}(?![a-z0-9])`, 'i').exec(lower);
        idx = m ? m.index : -1;
      } else {
        idx = lower.indexOf(term);
      }
      if (idx >= 0 && (best < 0 || idx < best)) best = idx;
    }
    if (best >= 0) hits.push({ pos: best, cls });
  }
  return hits.sort((x, y) => x.pos - y.pos).map((h) => h.cls).join(',');
}

/**
 * Guard against treating opposite-polarity or differently-numbered statements as duplicates
 * (inspired by Magpie's `guard`): e.g. "不上传到云盘" vs "上传到云盘", "Camera05 阈值 0.035" vs
 * "Camera05 阈值 0.030", "开启 AMP" vs "关闭 AMP", "Windows 下…" vs "Linux 下…".
 */
export function hasPolarityConflict(a: string, b: string): boolean {
  const na = extractNumbers(a), nb = extractNumbers(b);
  if (na.length > 0 && nb.length > 0 && na.join(',') !== nb.join(',')) return true;
  if (negationParity(a) !== negationParity(b)) return true;
  for (const g of OPPOSITE_GROUPS) {
    const sa = oppositeSequence(a, g), sb = oppositeSequence(b, g);
    if (sa && sb && sa !== sb) return true;
  }
  return false;
}

export interface Query {
  text: string;
  kinds?: Kind[];
  projectId?: string | null;
  /** include superseded/archived/private bodies; default false */
  all?: boolean;
  limit?: number;
  /** Disable relationship scoring for independent workers and internal similarity checks. */
  graph?: boolean;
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

/** project id → its searchable names: the id, its parts (Alpha-LED → alpha, led) and the card's aliases (阿尔法) */
function projectNames(pool: MemRecord[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const c of pool) {
    if (c.meta.kind !== 'project' || c.meta.status !== 'active') continue;
    const id = c.meta.projects?.[0] ?? c.meta.id.slice(4);
    names.set(id, [id, ...id.split(/[-_]/), ...((c.meta.aliases as string[] | undefined) ?? [])].join(' '));
  }
  return names;
}

/** Detect projects explicitly named in the query text via exact id, card aliases, or distinctive id segments. */
function mentionedProjects(queryText: string, pool: MemRecord[]): Set<string> {
  const exact = new Set<string>();
  const byPart = new Set<string>();
  const matchesTerm = (term: string) => {
    const t = term.trim();
    if (t.length < 2) return false;
    if (/^[a-zA-Z0-9_-]+$/.test(t)) return new RegExp(`(?<![a-zA-Z0-9])${escapeRegExp(t)}(?![a-zA-Z0-9])`, 'i').test(queryText);
    return queryText.toLowerCase().includes(t.toLowerCase());
  };
  for (const c of pool) {
    if (c.meta.kind !== 'project' || c.meta.status !== 'active') continue;
    const id = c.meta.projects?.[0] ?? c.meta.id.slice(4);
    const aliases = (c.meta.aliases as string[] | undefined) ?? [];
    if (matchesTerm(id) || aliases.some(matchesTerm)) {
      exact.add(id);
      continue;
    }
    if (id.split(/[-_]/).some((seg) => seg.length >= 3 && matchesTerm(seg))) byPart.add(id);
  }
  return exact.size ? exact : byPart;
}

function docText(r: MemRecord, names: Map<string, string>): string {
  const m = r.meta;
  // title weighs 3x, tags/applies_to 2x; project names once, so "阿尔法 阈值" finds Alpha-LED records that never say 阿尔法
  const head = [m.title, m.title, m.title, ...(m.tags ?? []), ...(m.tags ?? []), m.applies_to ?? '', m.applies_to ?? '', ...(m.projects ?? []).map((p) => names.get(p) ?? [p, ...p.split(/[-_]/)].join(' '))].join(' ');
  return `${head} ${m.private ? '' : r.body}`;
}

function snippet(r: MemRecord, qTokens: Set<string>): string {
  if (r.meta.private) return '';
  const lines = r.body.split('\n').filter((l) => l.trim());
  const best = lines.find((l) => tokenize(l).some((t) => t.length > 1 && qTokens.has(t))) ?? lines[0] ?? '';
  return best.length > 160 ? best.slice(0, 157) + '…' : best;
}

export async function search(cfg: Config, q: Query, all?: MemRecord[]): Promise<Hit[]> {
  const words = q.text.match(ASCII_RUN) ?? [];
  const compounds = words.filter((w) => tokenize(w).length > 1).map((w) => w.toLowerCase());
  // A file extension alone (e.g. js in statusline.js) is not evidence for a module.
  const files = compounds
    .map((w) => /([^/]+)\.([a-z0-9]{1,5})$/.exec(w))
    .filter((m): m is RegExpExecArray => m !== null && FILE_EXT.has(m[2]))
    .map(([file, stem, ext]) => ({ file, stem, ext, parts: stem.split('.').filter((p) => p.length >= 2 || /\d/.test(p)) }));
  const extensions = new Set(files.map((f) => f.ext).filter((ext) => !words.some((w) => w.toLowerCase() === ext)));
  const qTokens = [...new Set(tokenize(q.text))].filter((t) => !extensions.has(t));
  if (!qTokens.length) return [];
  const pool = all ?? (await scanAll(cfg));
  const d0 = today(cfg.timezone);
  const records = pool.filter(
    (r) =>
      r.meta.kind !== 'project' &&
      (q.all || (!r.meta.private && r.meta.status !== 'superseded' && r.meta.status !== 'archived' && !isExpired(r.meta, d0))) &&
      (!q.kinds?.length || q.kinds.includes(r.meta.kind)),
  );
  const cards = pool.filter((r) => r.meta.kind === 'project' && !r.meta.private && !isExpired(r.meta, d0));
  const names = projectNames(cards);
  const mentioned = mentionedProjects(q.text, cards);
  const docs = records.map((r) => {
    const toks = tokenize(docText(r, names));
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { r, tf, len: toks.length };
  });
  const N = docs.length || 1;
  const avg = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const df = new Map<string, number>();
  for (const t of qTokens) df.set(t, docs.filter((d) => d.tf.has(t)).length);
  const qSet = new Set(qTokens);
  const qStrong = qTokens.filter((t) => !CJK_CHAR.test(t));
  const qHasStrong = qStrong.length > 0;
  const qCjkOnly = qTokens.every((t) => CJK_TOKEN.test(t));
  const qWeakTotal = qTokens.filter((t) => CJK_CHAR.test(t)).length;
  // track clause-level strong tokens so a multi-topic query cannot pass on a single incidental bigram (e.g. "计算" or "能合")
  const clauses = q.text.trim().split(/\s+/);
  const qClauses = clauses.map((c) => [...new Set(tokenize(c).filter((t) => !CJK_CHAR.test(t) && !extensions.has(t)))])
    .filter((cs) => cs.length > 0);
  const repeated = new Set<string>(), seen = new Set<string>();
  for (const t of qClauses.flat()) {
    if (seen.has(t)) repeated.add(t);
    seen.add(t);
  }
  const hits: Hit[] = [];
  const borderline = new Map<string, Hit>();
  const whole = new Set(clauses.filter((s) => s.length >= 2).map((s) => s.toLowerCase()));
  const useGraph = q.graph !== false && !q.all;
  for (const d of docs) {
    let s = 0;
    let strongMatched = 0;
    let weakMatched = 0;
    for (const t of qTokens) {
      const f = d.tf.get(t);
      if (!f) continue;
      const weak = CJK_CHAR.test(t);
      if (weak) weakMatched++;
      else strongMatched++;
      const idf = Math.log(1 + (N - df.get(t)! + 0.5) / (df.get(t)! + 0.5));
      // single CJK characters only break ties; bigrams and words carry the match
      const w = weak ? 0.2 : repeated.has(t) ? 1.6 : 1;
      s += (w * idf * f * (K1 + 1)) / (f + K1 * (1 - B + (B * d.len) / avg));
    }
    if (s <= 0) continue;
    // noise gate 1: reject hits that only match incidental single CJK chars (unless a short CJK-only query matched every char)
    if (qHasStrong && strongMatched === 0 && !(qCjkOnly && qWeakTotal <= 4 && weakMatched === qWeakTotal)) continue;
    let matched = 0;
    if (qClauses.length >= 2) {
      matched = qClauses.filter((cs) => cs.some((t) => d.tf.has(t))).length;
      if (files.length && matched < 3 && !files.some((f) => d.tf.has(f.file) || d.tf.has(f.stem) || (f.parts.length > 0 && f.parts.every((p) => d.tf.has(p))))) continue;
      // Overlapping fragments from the same clause are correlated. Keep exact technical identifiers intact.
      if (matched && matched < strongMatched && !compounds.some((w) => d.tf.has(w))) s *= Math.sqrt(matched / strongMatched);
    }
    const m = d.r.meta;
    // One weak clause is insufficient by itself. A whole term in the title can be
    // corroborated by a direct link, but can never seed an expansion of its own.
    const weak = qClauses.length >= 2 && qStrong.length >= 5 && strongMatched < 2 && matched < 2;
    if (weak && (!useGraph || !tokenize(m.title).some((t) => whole.has(t) && qSet.has(t)))) continue;
    s *= CONF[m.confidence ?? 'verified'] ?? 1;
    if (m.status === 'proposed') s *= 0.5;
    if (mentioned.size) {
      if (m.projects?.some((p) => mentioned.has(p))) s *= 1.6;
    } else if (q.projectId && m.projects?.includes(q.projectId)) {
      s *= 1.5;
    }
    const hit: Hit = {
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
    };
    if (weak) borderline.set(hit.id, hit);
    else hits.push(hit);
  }
  if (!hits.length) return [];
  hits.sort((a, b) => b.score - a.score);
  const graph = useGraph || q.expand ? buildGraph(pool, d0) : undefined;
  if (graph && useGraph) {
    // Freeze the lexical seeds. Count the strongest vote once, never cascade, and
    // close at most a quarter of the gap to the seed without displacing it.
    const support = new Map<string, number>();
    for (const seed of hits.slice(0, 3)) {
      if (seed.status !== 'active' || seed.score < hits[0].score * 0.6) continue;
      for (const e of graph.neighbors(seed.id)) {
        if (support.has(e.id)) continue;
        support.set(e.id, seed.score);
        const candidate = borderline.get(e.id);
        if (candidate) {
          // A rare single term can score higher than the lexical seed that rescued it.
          candidate.score = Math.min(candidate.score, seed.score * 0.75);
          hits.push(candidate);
        }
      }
    }
    for (const h of hits) {
      const vote = support.get(h.id);
      if (vote && vote > h.score) h.score = Math.round((h.score + 0.25 * Math.min(h.score, vote - h.score)) * 1000) / 1000;
    }
    hits.sort((a, b) => b.score - a.score);
  }
  const top = hits.slice(0, q.limit ?? 10);
  if (q.expand && graph) {
    const listed = new Set(top.map((h) => h.id));
    for (const h of top.slice(0, 3)) {
      const linked = graph.neighbors(h.id).filter((e) =>
        e.kind !== 'project' && (!q.kinds?.length || q.kinds.includes(e.kind)) && !listed.has(e.id));
      if (linked.length) h.linked = linked.slice(0, 6);
    }
  }
  return top;
}

/** Bigram/word Jaccard similarity, used to flag near-duplicates on write. */
export function similarity(a: string, b: string): number {
  const A = new Set(baseTokens(a)), Bs = new Set(baseTokens(b));
  if (!A.size || !Bs.size) return 0;
  let inter = 0;
  for (const t of A) if (Bs.has(t)) inter++;
  return inter / (A.size + Bs.size - inter);
}
