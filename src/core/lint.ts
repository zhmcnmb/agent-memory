import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { buildGraph, wikilinks } from './links.js';
import { isExpired, isStale, today, tzSuffix, validate, type Meta, type MemRecord } from './model.js';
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
  await lintManagedDirs(cfg.vault, add);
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
      const scopePart = m.scope === 'project' ? (m.projects ?? []).slice().sort().join(',') : m.scope === 'platform' ? (m.platforms ?? []).slice().sort().join(',') : m.scope === 'host' ? (m.hosts ?? []).slice().sort().join(',') : '';
      const chain = m.kind === 'journal' || m.kind === 'project' ? m.kind : 'knowledge';
      const tk = `${chain}|${m.scope}|${scopePart}|${m.topic_key.toLowerCase()}`;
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
    for (const p of m.projects ?? []) if (m.kind !== 'project' && !cards.has(p)) add('warn', r.path, `project ${p} has no card`);
    if (m.status === 'active' && isExpired(m, d0)) add('info', r.path, `expired ${m.valid_until}: renew, supersede or archive`);
    if (m.status === 'active' && isStale(m, d0)) add('info', r.path, `fact verified ${m.verified_at}, over 90 days: re-check`);
    if (m.status === 'proposed' && now - Date.parse(m.created) > 7 * 86_400_000) add('info', r.path, 'proposed for over 7 days');
  }
  const order = { error: 0, warn: 1, info: 2 };
  return issues.sort((a, b) => order[a.level] - order[b.level] || a.path.localeCompare(b.path));
}

async function lintManagedDirs(vault: string, add: (level: Issue['level'], p: string, msg: string) => void): Promise<void> {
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
        if (CONFLICT_COPY.test(ent.name)) add('warn', r, 'looks like a sync conflict copy: merge it into the original and remove it');
        if (checkRuleFm && ent.name.endsWith('.md')) {
          try {
            parse(await fs.readFile(path.join(dir, ent.name), 'utf8'));
          } catch (e) {
            add('error', r, `unreadable rule frontmatter: ${(e as Error).message}`);
          }
        }
      }
    }
  };
  await walk(path.join(vault, 'rules'), 'rules', true);
  await walk(path.join(vault, 'skills'), 'skills', false);
}
