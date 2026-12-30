import { promises as fs } from 'node:fs';
import path from 'node:path';
import { OVERVIEW_MAX_CHARS, OVERVIEW_MAX_LINES } from './brief.js';
import type { Config } from './config.js';
import { buildGraph, wikilinks } from './links.js';
import { isExpired, isStale, today, tzSuffix, validate, type Meta, type MemRecord } from './model.js';
import { reachKey } from './records.js';
import { hasPolarityConflict } from './search.js';
import { listFiles, parse, parseJson } from './vault.js';

/** Read-only health check of the vault: broken files, chains and links that brief and search silently skip. */
export interface Issue { level: 'error' | 'warn' | 'info'; path: string; msg: string }

// amem file names turn spaces into '-', so ' (1).md' is a copy made by a sync tool or the OS
const CONFLICT_COPY = /sync-conflict|\.conflict|\(conflict| \(\d+\)\.md$/i;

export async function lint(cfg: Pick<Config, 'vault' | 'timezone'>): Promise<Issue[]> {
  const d0 = today(cfg.timezone);
  const issues: Issue[] = [];
  const add = (level: Issue['level'], p: string, msg: string) => issues.push({ level, path: p, msg });
  // check .amv.json validity when present
  const amvPath = path.join(cfg.vault, '.amv.json');
  try {
    const raw = await fs.readFile(amvPath, 'utf8');
    const j = parseJson(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) add('error', '.amv.json', 'must be a JSON object');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') add('error', '.amv.json', `unreadable: ${(e as Error).message}`);
  }
  // check rules/ frontmatter and conflict copies under rules/ and skills/
  const ruleDocs = await lintManagedDirs(cfg.vault, add);
  const recs: MemRecord[] = [];
  for (const rel of await listFiles(cfg.vault, { archive: true })) {
    if (CONFLICT_COPY.test(path.basename(rel))) add('warn', rel, 'looks like a sync conflict copy: merge it into the original and remove it');
    try {
      const { meta, body } = parse(await fs.readFile(path.join(cfg.vault, rel), 'utf8'));
      if (meta.amv !== 1) add('warn', rel, 'not an amem record (no amv: 1); brief and search ignore it');
      else recs.push({ meta: meta as Meta, body, path: rel });
    } catch (e) {
      add('error', rel, `unreadable: ${(e as Error).message}`);
    }
  }
  const byId = new Map<string, MemRecord>();
  const activeTopics = new Map<string, string>();
  const cards = new Set(recs.filter((r) => r.meta.kind === 'project' && r.meta.status === 'active').map((r) => r.meta.projects?.[0] ?? r.meta.id.slice(4)));
  const g = buildGraph(recs);
  const now = Date.now();
  for (const r of recs) {
    const m = r.meta;
    if (byId.has(m.id)) add('error', r.path, `duplicate id ${m.id} (also ${byId.get(m.id)!.path})`);
    byId.set(m.id, r);
    for (const p of validate(m)) add('error', r.path, p);
    if (m.status === 'active' && m.topic_key) {
      const chain = m.kind === 'journal' || m.kind === 'project' ? m.kind : 'knowledge';
      const tk = `${chain}\x1f${reachKey(m)}\x1f${m.topic_key.toLowerCase()}`;
      if (activeTopics.has(tk)) add('warn', r.path, `duplicate active topic_key ${m.topic_key} (also ${activeTopics.get(tk)})`);
      else activeTopics.set(tk, r.path);
    }
    if (r.path.startsWith('_archive/') !== (m.status === 'archived')) add('error', r.path, `status ${m.status} does not match location`);
    const relNoArch = r.path.replace(/^_archive\//, '');
    if (m.kind === 'journal' && m.projects?.[0] && !relNoArch.startsWith(`projects/${m.projects[0]}/journal/`))
      add('error', r.path, `journal belongs to project ${m.projects[0]} but sits outside projects/${m.projects[0]}/journal/`);
    if (m.kind === 'project' && m.projects?.[0]) {
      const wantPath = `projects/${m.projects[0]}/project.md`;
      if (relNoArch !== wantPath) add('error', r.path, `project card for ${m.projects[0]} should live at ${wantPath}`);
      if (m.id !== `prj_${m.projects[0]}`) add('error', r.path, `project card id ${m.id} does not match projects[0] (${m.projects[0]})`);
    }
  }
  for (const r of recs) {
    const m = r.meta;
    const live = m.status === 'active' || m.status === 'proposed';
    for (const s of m.supersedes ?? []) if (!byId.has(s)) add('error', r.path, `supersedes unknown ${s}`);
    if (m.superseded_by) {
      const n = byId.get(m.superseded_by);
      if (!n) add('error', r.path, `superseded_by unknown ${m.superseded_by}`);
      else if (!n.meta.supersedes?.includes(m.id)) add('warn', r.path, `${m.superseded_by} does not list it in supersedes`);
    } else if (m.status === 'superseded') add('warn', r.path, 'superseded without superseded_by');
    if (m.status !== 'archived')
      for (const l of wikilinks(r)) {
        const t = g.resolve(l.target);
        if (!t) add('warn', r.path, `broken link [[${l.target}]]`);
        else if (t.meta.status === 'archived') add('warn', r.path, `links to archived ${t.meta.id}: brief, search and amem_get no longer see it`);
      }
    const offsetIs = (v: string, want: string) => v.endsWith(want) || (want === '+00:00' && v.endsWith('Z'));
    // a host whose writer predates the vault zone (or a hand edit) puts another calendar date on the same instant
    if (cfg.timezone)
      for (const k of ['created', 'updated'] as const) {
        const v = m[k];
        if (typeof v === 'string' && Date.parse(v) && !offsetIs(v, tzSuffix(cfg.timezone, new Date(v)))) add('warn', r.path, `${k} ${v} is not in vault timezone ${cfg.timezone}`);
      }
    if (!live) continue;
    if (m.status === 'active' && m.kind === 'project' && !m.private) {
      const trimmed = r.body.trim();
      const lines = trimmed ? trimmed.split(/\r?\n/).filter((l) => l.trim()).length : 0;
      const chars = trimmed.length;
      if (lines > OVERVIEW_MAX_LINES || chars > OVERVIEW_MAX_CHARS) {
        add('info', r.path, `project overview exceeds brief limit (${lines} lines, ${chars} chars; max ${OVERVIEW_MAX_LINES}/${OVERVIEW_MAX_CHARS}) and will be truncated`);
      }
    }
    for (const p of m.projects ?? []) if (m.kind !== 'project' && !cards.has(p)) add('warn', r.path, `project ${p} has no card`);
    if (m.status === 'active' && isExpired(m, d0)) add('info', r.path, `expired ${m.valid_until}: renew, supersede or archive`);
    if (m.status === 'active' && isStale(m, d0)) add('info', r.path, `fact verified ${m.verified_at}, over 90 days: re-check`);
    if (m.status === 'proposed' && now - Date.parse(m.created) > 7 * 86_400_000) add('info', r.path, 'proposed for over 7 days');
  }
  lintRulePrefDup(ruleDocs, recs, d0, add);
  const order = { error: 0, warn: 1, info: 2 };
  return issues.sort((a, b) => order[a.level] - order[b.level] || a.path.localeCompare(b.path));
}

interface RuleDoc { path: string; body: string }

const RULE_DUP_CLAUSE_COVERAGE = 0.7;
const NEG_PREFIX = /^(?:[不没别勿未无非莫禁否]+|(?:do\s*not|don't|dont|cannot|can't|cant|never|not|no|without|forbid|disable)\s+)/i;
const PRECEDING_NEG = /(?:[不没别勿未无非莫禁否]|(?:donot|dont|cannot|cant|never|not|no|without|forbid|disable))$/;

function stripMarkdown(s: string): string {
  return s
    .replace(/^\s{0,3}(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)/gm, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/[*_`~]/g, '');
}

function normCompact(s: string): string {
  return stripMarkdown(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

function clauseTokens(s: string): Set<string> {
  const clean = stripMarkdown(s).toLowerCase();
  const out = new Set<string>();
  for (const r of clean.match(/[\u3400-\u9fff\uf900-\ufaff]+/g) ?? []) {
    if (r.length === 1) out.add(r);
    for (let i = 0; i < r.length - 1; i++) out.add(r.slice(i, i + 2));
  }
  for (const w of clean.match(/[a-z0-9]+/g) ?? []) {
    if (w.length >= 2 || /\d/.test(w)) out.add(w);
  }
  return out;
}

function numbersIn(s: string): string[] {
  return [...new Set(s.match(/\d+(?:\.\d+)?/g) ?? [])];
}

function hasSubclauseNegFlip(clause: string, ruleNorm: string): boolean {
  const subs = clause.split(/[,，、:：()（）]+/).map((x) => x.trim()).filter(Boolean);
  for (const sub of subs) {
    const sn = normCompact(sub);
    if (sn.length < 4) continue;
    const negM = NEG_PREFIX.exec(sub);
    if (negM) {
      const bare = normCompact(sub.slice(negM[0].length));
      if (bare.length >= 4) {
        const idx = ruleNorm.indexOf(bare);
        if (idx >= 0 && !PRECEDING_NEG.test(ruleNorm.slice(0, idx))) return true;
      }
    } else {
      const idx = ruleNorm.indexOf(sn);
      if (idx >= 0 && PRECEDING_NEG.test(ruleNorm.slice(0, idx))) return true;
    }
  }
  return false;
}

/** Zero-LLM advisory hint when an active global preference's first paragraph is already covered by rules/*.md. */
function lintRulePrefDup(
  ruleDocs: RuleDoc[],
  recs: MemRecord[],
  d0: string,
  add: (level: Issue['level'], p: string, msg: string) => void,
): void {
  if (!ruleDocs.length) return;
  const ruleClauses: { file: string; raw: string; norm: string; toks: Set<string>; nums: Set<string> }[] = [];
  for (const doc of ruleDocs) {
    for (const rawLine of doc.body.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!trimmed || /^#{1,6}\s/.test(trimmed)) continue;
      const cleanLine = stripMarkdown(trimmed);
      const parts = cleanLine.split(/[;；。！？]+/).map((x) => x.trim()).filter(Boolean);
      for (const part of parts) {
        const n = normCompact(part);
        if (n.length >= 6) ruleClauses.push({ file: doc.path, raw: part, norm: n, toks: clauseTokens(part), nums: new Set(numbersIn(part)) });
      }
      if (parts.length > 1) {
        const n = normCompact(cleanLine);
        if (n.length >= 6) ruleClauses.push({ file: doc.path, raw: cleanLine, norm: n, toks: clauseTokens(cleanLine), nums: new Set(numbersIn(cleanLine)) });
      }
    }
  }
  if (!ruleClauses.length) return;

  for (const r of recs) {
    const m = r.meta;
    if (m.status !== 'active' || m.kind !== 'preference' || m.scope !== 'global' || m.private || isExpired(m, d0)) continue;
    const firstPara = r.body.trim().split(/\r?\n\s*\r?\n/)[0]?.replace(/\s*\n\s*/g, ' ').trim() ?? '';
    const text = normCompact(firstPara).length >= 4 ? firstPara : `${m.title} ${firstPara}`.trim();
    const clauses = stripMarkdown(text).split(/[;；。！？\n]+/).map((x) => x.trim()).filter((x) => normCompact(x).length >= 4);
    if (!clauses.length) continue;

    const matchedFiles = new Set<string>();
    let minScore = 1;
    let checked = 0;
    for (const cl of clauses) {
      const cn = normCompact(cl);
      const ctoks = clauseTokens(cl);
      if (!ctoks.size) continue;
      checked++;
      const cnums = numbersIn(cl);
      let bestScore = 0;
      let bestFile = '';
      for (const rc of ruleClauses) {
        if (cnums.some((num) => !rc.nums.has(num))) continue;
        if (hasPolarityConflict(cl, rc.raw) || hasSubclauseNegFlip(cl, rc.norm)) continue;
        const idx = rc.norm.indexOf(cn);
        if (idx >= 0 && cn.length >= 6) {
          if (!PRECEDING_NEG.test(rc.norm.slice(0, idx))) {
            bestScore = 1;
            bestFile = rc.file;
            break;
          }
          continue;
        }
        let hit = 0;
        for (const t of ctoks) if (rc.toks.has(t)) hit++;
        const cov = hit / ctoks.size;
        if (cov > bestScore) {
          bestScore = cov;
          bestFile = rc.file;
        }
      }
      if (bestScore < minScore) minScore = bestScore;
      if (bestFile) matchedFiles.add(bestFile);
    }
    if (checked > 0 && minScore >= RULE_DUP_CLAUSE_COVERAGE && matchedFiles.size > 0) {
      add('info', r.path, `global preference appears covered by ${[...matchedFiles].sort().join(', ')}: consider keeping one source of truth`);
    }
  }
}

async function lintManagedDirs(vault: string, add: (level: Issue['level'], p: string, msg: string) => void): Promise<RuleDoc[]> {
  const ruleDocs: RuleDoc[] = [];
  const walk = async (dir: string, rel: string, checkRuleFm: boolean): Promise<void> => {
    const ents = await fs.readdir(dir, { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT') return [];
      throw e;
    });
    for (const ent of ents) {
      const r = `${rel}/${ent.name}`;
      if (ent.isDirectory()) {
        if (ent.name === '__pycache__' || ent.name === 'node_modules' || ent.name === '.git') continue;
        await walk(path.join(dir, ent.name), r, false);
      } else if (ent.isFile()) {
        const isConflict = CONFLICT_COPY.test(ent.name);
        if (isConflict) add('warn', r, 'looks like a sync conflict copy: merge it into the original and remove it');
        if (checkRuleFm && ent.name.endsWith('.md')) {
          try {
            const { body } = parse(await fs.readFile(path.join(dir, ent.name), 'utf8'));
            if (!isConflict) ruleDocs.push({ path: r, body });
          } catch (e) {
            add('error', r, `unreadable rule frontmatter: ${(e as Error).message}`);
          }
        }
      }
    }
  };
  await walk(path.join(vault, 'rules'), 'rules', true);
  await walk(path.join(vault, 'skills'), 'skills', false);
  return ruleDocs;
}
