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
  // Split slashes before dots so slash-prefixed dotted IDs (aliapi/gpt-6.2-sol, PyQt5/Python3.10, Views/MainWindow.xaml.cs)
  // emit the intact dotted identifier alongside its dot/underscore/camel sub-parts.
  for (const sp of raw.split('/').filter(Boolean)) {
    add(sp);
    for (const dp of sp.split('.').filter(Boolean)) {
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
  /** include superseded, expired and private records; default false. `_archive/` is never searched (get by id still reads it) */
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
// Coverage-gate parameters: tighter TF saturation (max 1.5x) and a virtual background corpus prior
// (max(20, 25% of N)) prevent IDF collapse on tiny or homogeneous vaults while filtering noise on large vaults.
const K1_COV = 0.5;
const COV_PRIOR_N = 20;
const COV_MIN_UNITS = 3;
const COV_LONG_UNITS = 4;
const COV_MIN_MATCHED_LONG = 1.5;
const COV_MIN_RATIO = 0.3;
const COV_MAX_REQ_UNITS = 2.3;
// Recent journals carry handoff state. Capped so a better topic match still wins: +20% when new, fading to 0 at 30 days.
const JOURNAL_RECENT_BOOST = 0.2, JOURNAL_RECENT_DAYS = 30;
const DAY_MS = 86_400_000;
// A replacement's title often names only the last step; the titles it replaced keep the topic findable.
const CHAIN_TITLES = 8;

interface AsciiUnit {
  raw: string;
  /** Emitted atomic sub-parts (len >= 2) when the word is a compound identifier. */
  leaves: string[];
  /** Total atomic split parts (excluding stripped file extensions), used to score partial matches. */
  parts: number;
}

/** Split a raw ASCII word into atomic leaf parts aligned with emitCompoundAscii() for coverage accounting. */
function splitAsciiLeaves(raw: string, extensions: Set<string>): { leaves: string[]; parts: number } {
  const rawLow = raw.toLowerCase();
  const all = new Set<string>();
  const leaves: string[] = [];
  const push = (tok: string) => {
    const t = tok.toLowerCase();
    if (!t || extensions.has(t) || all.has(t)) return;
    all.add(t);
    if (t.length >= 2) leaves.push(t);
  };
  for (const sp of raw.split('/').filter(Boolean)) {
    for (const dp of sp.split('.').filter(Boolean)) {
      const dpLow = dp.toLowerCase();
      if (extensions.has(dpLow)) continue;
      const segs = dp.split(/[_-]+/).filter(Boolean);
      // Keep dot-segment intact (e.g. gpt-6, 2-sol) when splitting on _/- would drop a 1-char piece emitCompoundAscii never emits.
      if (segs.length > 1 && dpLow !== rawLow && segs.some((s) => s.length < 2)) {
        push(dp);
        continue;
      }
      for (const seg of segs) {
        const segLow = seg.toLowerCase();
        const sub = seg.split(CAMEL_DIGIT).filter(Boolean);
        // Keep hyphen/dot sub-segment intact (e.g. c1, c3, python3, ocrv6) when camel/digit split would drop 1-char pieces.
        if (sub.length > 1 && segLow !== rawLow && sub.some((p) => p.length < 2)) {
          push(seg);
        } else if (sub.length > 1) {
          for (const p of sub) push(p);
        } else {
          push(seg);
        }
      }
    }
  }
  return { leaves, parts: all.size };
}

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

/** Titles of the records `r` replaced, nearest first; private ones neither show nor lead further back. */
function chainTitles(r: MemRecord, byId: Map<string, MemRecord>): string {
  const chain = new Set<MemRecord>([r]);
  for (const x of chain) {
    for (const id of x.meta.supersedes ?? []) {
      const old = byId.get(id);
      if (old && !old.meta.private && chain.size <= CHAIN_TITLES) chain.add(old);
    }
  }
  return [...chain].slice(1).map((x) => x.meta.title).join(' ');
}

function docText(r: MemRecord, names: Map<string, string>, byId: Map<string, MemRecord>): string {
  const m = r.meta;
  // title weighs 3x, tags/applies_to 2x; project names once, so "阿尔法 阈值" finds Alpha-LED records that never say 阿尔法
  const head = [m.title, m.title, m.title, ...(m.tags ?? []), ...(m.tags ?? []), m.applies_to ?? '', m.applies_to ?? '', ...(m.projects ?? []).map((p) => names.get(p) ?? [p, ...p.split(/[-_]/)].join(' '))].join(' ');
  return `${head} ${chainTitles(r, byId)} ${m.private ? '' : r.body}`;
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
  const byId = new Map(pool.map((r) => [r.meta.id, r]));
  const docs = records.map((r) => {
    const toks = tokenize(docText(r, names, byId));
    const tf = new Map<string, number>();
    for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
    return { r, tf, len: toks.length };
  });
  const N = docs.length || 1;
  const avg = docs.reduce((s, d) => s + d.len, 0) / N || 1;
  const dfMap = new Map<string, number>();
  const idfMap = new Map<string, number>();
  const nEff = N + Math.max(COV_PRIOR_N, N * 0.25);
  const idfCovMap = new Map<string, number>();
  const idfCovDefault = Math.log(1 + (nEff + 0.5) / 0.5);
  for (const t of qTokens) {
    const dft = docs.filter((d) => d.tf.has(t)).length;
    dfMap.set(t, dft);
    idfMap.set(t, Math.log(1 + (N - dft + 0.5) / (dft + 0.5)));
    idfCovMap.set(t, Math.log(1 + (nEff - dft + 0.5) / (dft + 0.5)));
  }
  const qSet = new Set(qTokens);
  const qStrong = qTokens.filter((t) => !CJK_CHAR.test(t));
  const qHasStrong = qStrong.length > 0;
  const qCjkOnly = qTokens.every((t) => CJK_TOKEN.test(t));
  const qWeakTotal = qTokens.filter((t) => CJK_CHAR.test(t)).length;
  // track clause-level strong tokens so a multi-topic query cannot pass on a single incidental bigram (e.g. "计算" or "能合")
  const clauses = q.text.trim().split(/\s+/);
  const qClauses = clauses.map((c) => [...new Set(tokenize(c).filter((t) => !CJK_CHAR.test(t) && !extensions.has(t)))])
    .filter((cs) => cs.length > 0);
  // Only CJK bigrams and standalone ASCII words count as repeated core terms across clauses;
  // shared sub-parts of distinct compound identifiers (e.g. "related" in select_related + prefetch_related) do not.
  const repeated = new Set<string>(), seen = new Set<string>();
  for (const c of clauses) {
    const cToks = new Set<string>();
    for (const run of c.match(CJK) ?? []) {
      for (let i = 0; i + 1 < run.length; i++) cToks.add(run.slice(i, i + 2));
    }
    for (const w of c.replace(CJK, ' ').match(ASCII_RUN) ?? []) {
      const low = w.toLowerCase();
      if (!extensions.has(low)) cToks.add(low);
    }
    for (const t of cToks) {
      if (seen.has(t)) repeated.add(t);
      seen.add(t);
    }
  }
  // Decompose query into semantic units (1 ASCII word = 1 unit; 2 CJK chars = 1 unit) for coverage gating.
  const asciiUnits: AsciiUnit[] = [];
  const seenAscii = new Set<string>();
  for (const rw of words) {
    const low = rw.toLowerCase();
    if (extensions.has(low) || seenAscii.has(low)) continue;
    seenAscii.add(low);
    const { leaves, parts } = splitAsciiLeaves(rw, extensions);
    asciiUnits.push({ raw: low, leaves, parts });
  }
  const cjkRuns = (q.text.match(CJK) ?? []).filter((r) => r.length >= 2);
  const totalUnits = asciiUnits.length + cjkRuns.reduce((sum, r) => sum + r.length / 2, 0);
  let idealCoverage = 0;
  if (totalUnits >= COV_MIN_UNITS) {
    for (const u of asciiUnits) idealCoverage += idfCovMap.get(u.raw) ?? idfCovDefault;
    for (const run of cjkRuns) {
      const charIdeal = new Float64Array(run.length);
      for (let i = 0; i + 1 < run.length; i++) {
        const w = idfCovMap.get(run.slice(i, i + 2)) ?? idfCovDefault;
        if (w > charIdeal[i]) charIdeal[i] = w;
        if (w > charIdeal[i + 1]) charIdeal[i + 1] = w;
      }
      for (let i = 0; i < run.length; i++) idealCoverage += charIdeal[i] * 0.5;
    }
  }
  const reqEffUnits = Math.min(COV_MIN_RATIO * totalUnits, COV_MAX_REQ_UNITS);

  const hits: Hit[] = [];
  for (const d of docs) {
    let s = 0;
    let strongMatched = 0;
    let weakMatched = 0;
    const lenNorm = 1 - B + (B * d.len) / avg;
    for (const t of qTokens) {
      const f = d.tf.get(t);
      if (!f) continue;
      const weak = CJK_CHAR.test(t);
      if (weak) weakMatched++;
      else strongMatched++;
      const idf = idfMap.get(t)!;
      // single CJK characters only break ties; bigrams and words carry the match
      const w = weak ? 0.2 : repeated.has(t) ? 1.6 : 1;
      s += (w * idf * f * (K1 + 1)) / (f + K1 * lenNorm);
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
    // noise gate 2 + 3: unit-level BM25 query coverage gate for non-short queries (totalUnits >= 3).
    // Short queries (1-2 words or <=5 CJK chars) bypass coverage so high-recall short lookups stay intact.
    let hasRareHeadAnchor = false;
    if (totalUnits >= COV_MIN_UNITS && idealCoverage > 0) {
      const covScore = (t: string, weight = 1) => {
        const f = d.tf.get(t);
        if (!f) return 0;
        return (weight * (idfCovMap.get(t) ?? idfCovDefault) * f * (K1_COV + 1)) / (f + K1_COV * lenNorm);
      };
      let ach = 0;
      let matchedUnits = 0;
      let asciiFull = 0;
      const usedPartial = new Set<string>();
      for (const u of asciiUnits) {
        const rw = repeated.has(u.raw) ? 1.6 : 1;
        if (d.tf.has(u.raw)) {
          matchedUnits += 1;
          asciiFull++;
          ach += covScore(u.raw, rw);
        } else if (u.parts > 1 && u.leaves.length > 0) {
          const hit = u.leaves.filter((p) => d.tf.has(p));
          if (hit.length === u.parts) {
            // All atomic parts matched (e.g. "05-08" matching "05–08")
            matchedUnits += 1;
            asciiFull++;
            ach += hit.reduce((sum, p) => sum + covScore(p, rw), 0) / hit.length;
          } else if (hit.length > 0) {
            // Strict partial compound match (e.g. "off" in CrashLoopBackOff): deduplicated & quadratically discounted
            const fresh = hit.filter((p) => !usedPartial.has(p));
            for (const p of fresh) usedPartial.add(p);
            if (fresh.length > 0) {
              const frac = fresh.length / u.parts;
              matchedUnits += frac * 0.5;
              ach += (fresh.reduce((sum, p) => sum + covScore(p), 0) / u.parts) * frac;
            }
          }
        }
      }
      for (const run of cjkRuns) {
        const charAch = new Float64Array(run.length);
        const seenInRun = new Set<string>();
        for (let i = 0; i + 1 < run.length; i++) {
          const bg = run.slice(i, i + 2);
          if (seenInRun.has(bg)) continue;
          const sc = covScore(bg, repeated.has(bg) ? 1.6 : 1);
          if (sc > 0) {
            seenInRun.add(bg);
            if (sc > charAch[i]) charAch[i] = sc;
            if (sc > charAch[i + 1]) charAch[i + 1] = sc;
          }
        }
        for (let i = 0; i < run.length; i++) {
          if (charAch[i] > 0) {
            ach += charAch[i] * 0.5;
            matchedUnits += 0.5;
          }
        }
      }
      // Rare head-entity anchor: when every ASCII identifier in the query matched fully and at least one
      // rare non-numeric identifier lives in this record's title/tags/chainTitles, preserve recall even if
      // the surrounding Chinese symptom words were paraphrased (e.g. "Tailscale 跨网段打洞失败").
      const rareDfLimit = Math.max(8, N * 0.04);
      if (asciiUnits.length >= 1 && asciiFull === asciiUnits.length) {
        const rareUnits = asciiUnits.filter(
          (u) => u.raw.length >= 3 && !/^\d+$/.test(u.raw) && (dfMap.get(u.raw) ?? 0) <= rareDfLimit,
        );
        if (rareUnits.length > 0) {
          const dm = d.r.meta;
          const headToks = new Set(tokenize([dm.title, ...(dm.tags ?? []), dm.applies_to ?? '', chainTitles(d.r, byId)].join(' ')));
          hasRareHeadAnchor = rareUnits.some(
            (u) => headToks.has(u.raw) || (u.parts > 1 && u.leaves.length === u.parts && u.leaves.every((p) => headToks.has(p))),
          );
        }
      }
      if (!hasRareHeadAnchor) {
        if (totalUnits >= COV_LONG_UNITS && matchedUnits < COV_MIN_MATCHED_LONG) continue;
        if (asciiUnits.length >= 2 && asciiFull === 0 && matchedUnits < 3) continue;
        if (totalUnits >= COV_LONG_UNITS && asciiFull === 0 && asciiUnits.some((u) => u.raw.length >= 3) && matchedUnits < 2.5) continue;
        const effUnits = (ach / idealCoverage) * totalUnits;
        if (effUnits < reqEffUnits) continue;
      }
    }
    // one weak clause of a multi-topic query is not a match (unless anchored by a rare title/head entity)
    if (!hasRareHeadAnchor && qClauses.length >= 2 && qStrong.length >= 5 && strongMatched < 2 && matched < 2) continue;
    const m = d.r.meta;
    s *= CONF[m.confidence ?? 'verified'] ?? 1;
    if (m.status === 'proposed') s *= 0.5;
    if (m.kind === 'journal') {
      const fresh = 1 - (Date.now() - Date.parse(m.created)) / DAY_MS / JOURNAL_RECENT_DAYS;
      if (fresh > 0) s *= 1 + JOURNAL_RECENT_BOOST * Math.min(1, fresh);
    }
    if (mentioned.size) {
      if (m.projects?.some((p) => mentioned.has(p))) s *= 1.6;
    } else if (q.projectId && m.projects?.includes(q.projectId)) {
      s *= 1.5;
    }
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
  if (!hits.length) return [];
  hits.sort((a, b) => b.score - a.score);
  const top = hits.slice(0, q.limit ?? 10);
  if (q.expand) {
    const graph = buildGraph(pool, d0);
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
