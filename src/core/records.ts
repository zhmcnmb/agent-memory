import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { withLock } from './lock.js';
import { assertSafeSegment, assertTransition, isoNow, newId, recordPath, validate, type Confidence, type Kind, type Meta, type MemRecord, type Scope, type Status } from './model.js';
import { scan } from './redact.js';
import { search, similarity } from './search.js';
import { atomicWrite, listFiles, parse, readRecord, resolveInVault, scanAll, serialize } from './vault.js';

export interface RememberInput {
  kind: Kind;
  title: string;
  body: string;
  scope?: Scope;
  projects?: string[];
  platforms?: string[];
  hosts?: string[];
  agents?: string[];
  confidence?: Confidence;
  applies_to?: string;
  reuse_rule?: string;
  verified_at?: string;
  valid_until?: string | null;
  evidence?: string[];
  tags?: string[];
  private?: boolean;
  supersedes?: string[];
  /** record ids (or `[[wikilinks]]`) this one relates to */
  related?: string[];
  /** extra frontmatter (project cards: aliases, paths, git_remote; importers: import) */
  extra?: Record<string, unknown>;
  /** human-authored writes (CLI by a person, approve) may create active preferences */
  byHuman?: boolean;
  /** importers force proposed */
  status?: Status;
  created?: string;
  id?: string;
  /** write even if a near-duplicate exists */
  force?: boolean;
}

export class AmemError extends Error {
  constructor(public code: 'invalid' | 'secret' | 'not_found' | 'forbidden' | 'conflict', message: string, public details?: unknown) {
    super(message);
  }
}

const JOURNAL_MAX_LINES = 5;
const CORE_KEYS = new Set(['amv', 'id', 'kind', 'title', 'status', 'scope', 'projects', 'platforms', 'hosts', 'agents', 'source', 'created', 'updated', 'confidence', 'applies_to', 'reuse_rule', 'verified_at', 'valid_until', 'supersedes', 'superseded_by', 'related', 'evidence', 'tags', 'private', 'approved_by', 'approved_at']);
const EDITABLE = ['related', 'title', 'confidence', 'applies_to', 'reuse_rule', 'verified_at', 'valid_until', 'evidence', 'tags', 'platforms', 'agents', 'private', 'projects', 'hosts', 'scope'] as const;
export type Patch = Partial<Pick<Meta, (typeof EDITABLE)[number]>> & { body?: string };

function secretCheck(...parts: unknown[]): void {
  const hits = scan(parts.map((p) => (typeof p === 'string' ? p : JSON.stringify(p ?? ''))).join('\n'));
  if (hits.length) throw new AmemError('secret', `refused: looks like a secret (${[...new Set(hits.map((h) => h.rule))].join(', ')})`);
}

function initialStatus(i: RememberInput): Status {
  return i.status ?? 'active'; // agent writes go live; only imports arrive proposed
}

function defaultScope(i: RememberInput): Scope {
  if (i.scope) return i.scope;
  if (i.kind === 'journal' || i.kind === 'project' || i.projects?.length) return 'project';
  if (i.platforms?.length) return 'platform';
  return 'global';
}

/** Locate a record by id. Fast path matches the embedded 8-char suffix; falls back to frontmatter scan if hand-renamed. */
export async function findPath(cfg: Config, id: string, { archive = true } = {}): Promise<string> {
  if (id.startsWith('prj_')) {
    const rel = `projects/${assertSafeSegment(id.slice(4), 'project id')}/project.md`;
    if (await fs.stat(path.join(cfg.vault, rel)).catch(() => null)) return rel;
  }
  const files = await listFiles(cfg.vault, { archive });
  const tail = `-${id.slice(-8)}-`;
  const rest: string[] = [];
  for (const rel of files) {
    if (!path.basename(rel).includes(tail)) {
      rest.push(rel);
      continue;
    }
    try {
      if (parse(await fs.readFile(path.join(cfg.vault, rel), 'utf8')).meta.id === id) return rel;
    } catch {
      // broken frontmatter is reported by lint
    }
  }
  for (const rel of rest) {
    try {
      if (parse(await fs.readFile(path.join(cfg.vault, rel), 'utf8')).meta.id === id) return rel;
    } catch {
      // skip unreadable files
    }
  }
  throw new AmemError('not_found', `no record ${id}`);
}

/** Agents pass ids; store `[[file stem]]` so Obsidian resolves the link and the graph view shows it. */
export async function toWikilinks(cfg: Config, refs: string[], self?: string): Promise<string[]> {
  const out: string[] = [];
  for (const ref of refs) {
    if (ref === self) continue;
    if (ref.startsWith('[[')) out.push(ref);
    else {
      // archived records are outside the live graph; project cards all share the stem `project`, so they use the path
      const rel = await findPath(cfg, ref, { archive: false });
      out.push(`[[${rel.endsWith('/project.md') ? rel.slice(0, -3) : path.basename(rel, '.md')}]]`);
    }
  }
  return [...new Set(out)];
}

export async function get(cfg: Config, id: string): Promise<MemRecord> {
  const { meta, body, path: p } = await readRecord(cfg.vault, await findPath(cfg, id));
  return { meta, body, path: p };
}

export async function remember(cfg: Config, i: RememberInput): Promise<MemRecord> {
  const body = i.body.trim() + '\n';
  if (i.kind === 'journal' && !i.status && body.trim().split('\n').length > JOURNAL_MAX_LINES)
    throw new AmemError('invalid', `journal body must be at most ${JOURNAL_MAX_LINES} lines; put details in an evidence file`);
  const now = isoNow();
  const clash = Object.keys(i.extra ?? {}).filter((k) => CORE_KEYS.has(k));
  if (clash.length) throw new AmemError('invalid', `extra cannot set core fields: ${clash.join(', ')}`);
  const meta: Meta = {
    amv: 1,
    id: i.id ?? (i.kind === 'project' ? `prj_${i.projects?.[0] ?? i.title}` : newId(i.kind)),
    kind: i.kind,
    title: i.title.trim(),
    status: initialStatus(i),
    scope: defaultScope(i),
    ...(i.projects?.length ? { projects: i.projects } : i.kind === 'project' ? { projects: [i.title.trim()] } : {}),
    ...(i.platforms?.length && { platforms: i.platforms }),
    ...(i.hosts?.length && { hosts: i.hosts }),
    ...(i.agents?.length && { agents: i.agents }),
    source: { agent: cfg.agent, host: cfg.host },
    created: i.created ?? now,
    ...(i.confidence && { confidence: i.confidence }),
    ...(i.applies_to && { applies_to: i.applies_to }),
    ...(i.reuse_rule && { reuse_rule: i.reuse_rule }),
    ...(i.verified_at && { verified_at: i.verified_at }),
    ...(i.valid_until && { valid_until: i.valid_until }),
    ...(i.supersedes?.length && { supersedes: i.supersedes }),
    ...(i.related?.length && { related: await toWikilinks(cfg, i.related, i.id) }),
    ...(i.evidence?.length && { evidence: i.evidence }),
    ...(i.tags?.length && { tags: i.tags }),
    ...(i.private && { private: true }),
    ...(i.byHuman && i.kind === 'preference' && { approved_by: 'human', approved_at: now }),
    ...i.extra,
  };
  const problems = validate(meta);
  if (problems.length) throw new AmemError('invalid', problems.join('; '), problems);
  secretCheck(meta.title, body, meta.applies_to, meta.reuse_rule, meta.evidence, meta.tags, meta.related, i.extra);
  const rel = recordPath(meta, cfg.host);
  return withLock(cfg.cache, async () => {
    if (!i.force && !i.status && (meta.kind === 'lesson' || meta.kind === 'decision' || meta.kind === 'fact' || meta.kind === 'preference')) {
      const dups = await findDuplicates(cfg, meta, body);
      if (dups.length) throw new AmemError('conflict', `possible duplicates: ${dups.map((d) => `${d.id} ${d.title}`).join('; ')}; update or supersede one, or pass force`, { possible_duplicates: dups });
    }
    for (const old of meta.supersedes ?? []) await findPath(cfg, old); // fail before writing anything
    try {
      await atomicWrite(resolveInVault(cfg.vault, rel), serialize(meta, body), { exclusive: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new AmemError('conflict', `${rel} already exists`);
      throw e;
    }
    // a proposed replacement must not retire the record it replaces until it is approved
    if (meta.status === 'active') await applySupersedes(cfg, meta);
    return { meta, body, path: rel };
  });
}

const DUP_THRESHOLD = 0.5;

export async function findDuplicates(cfg: Config, meta: Pick<Meta, 'kind' | 'title' | 'supersedes'>, body: string): Promise<{ id: string; title: string; similarity: number }[]> {
  const all = await scanAll(cfg);
  const text = `${meta.title}\n${body}`;
  const out = [];
  for (const h of await search(cfg, { text, kinds: [meta.kind], limit: 3 }, all)) {
    if (meta.supersedes?.includes(h.id)) continue;
    const r = all.find((x) => x.meta.id === h.id)!;
    const sim = similarity(text, `${r.meta.title}\n${r.body}`);
    if (sim >= DUP_THRESHOLD) out.push({ id: h.id, title: h.title, similarity: Math.round(sim * 100) / 100 });
  }
  return out;
}

async function applySupersedes(cfg: Config, meta: Meta): Promise<void> {
  for (const old of meta.supersedes ?? []) {
    const r = await readRecord(cfg.vault, await findPath(cfg, old));
    if (r.meta.status === 'superseded' || r.meta.status === 'archived') continue;
    await atomicWrite(resolveInVault(cfg.vault, r.path), serialize({ ...r.meta, status: 'superseded', superseded_by: meta.id, updated: isoNow() }, r.body, r.doc));
  }
}

export async function update(cfg: Config, id: string, patch: Patch, { byHuman = false } = {}): Promise<MemRecord> {
  if (!Object.keys(patch).length) throw new AmemError('invalid', 'nothing to update');
  const bad = Object.keys(patch).filter((k) => k !== 'body' && !(EDITABLE as readonly string[]).includes(k));
  if (bad.length) throw new AmemError('invalid', `not editable: ${bad.join(', ')} (use supersede/archive/approve)`);
  return withLock(cfg.cache, async () => {
    const r = await readRecord(cfg.vault, await findPath(cfg, id, { archive: false }));
    if (r.meta.status !== 'active' && r.meta.status !== 'proposed') throw new AmemError('forbidden', `${id} is ${r.meta.status}`);
    // trust boundary: an approved preference changes only by a human or through a new proposal
    // links only add graph edges, never change what a record says, so any agent may add them
    const linkOnly = Object.keys(patch).every((k) => k === 'related');
    if (r.meta.kind === 'preference' && r.meta.status === 'active' && !byHuman && !linkOnly)
      throw new AmemError('forbidden', `${id} is an approved preference; propose a replacement with supersedes instead`);
    // agents only edit their own notes; correcting someone else's goes through supersede so history survives
    if (!byHuman && !linkOnly && r.meta.source.agent !== cfg.agent)
      throw new AmemError('forbidden', `${id} was written by ${r.meta.source.agent}; use supersede to correct it`);
    const { body: newBody, ...fields } = patch;
    if (fields.related) fields.related = [...new Set([...(r.meta.related ?? []), ...(await toWikilinks(cfg, fields.related, id))])];
    // a link is not an edit of the content: keep `updated` meaning "the author last changed it"
    const meta = { ...r.meta, ...fields, ...(!linkOnly && { updated: isoNow() }) } as Meta;
    const body = newBody === undefined ? r.body : newBody.trim() + '\n';
    const problems = validate(meta);
    if (problems.length) throw new AmemError('invalid', problems.join('; '), problems);
    secretCheck(meta.title, body, meta.applies_to, meta.reuse_rule, meta.evidence, meta.tags, meta.related);
    await atomicWrite(resolveInVault(cfg.vault, r.path), serialize(meta, body, r.doc));
    return { meta, body, path: r.path };
  });
}

export async function approve(cfg: Config, id: string): Promise<MemRecord> {
  return setStatus(cfg, id, 'active', { approved_by: 'human', approved_at: isoNow() });
}

/** Archive = move under `_archive/` keeping the relative path; recoverable by moving it back. */
export async function archive(cfg: Config, id: string): Promise<MemRecord> {
  return withLock(cfg.cache, async () => {
    const r = await readRecord(cfg.vault, await findPath(cfg, id, { archive: false }));
    assertTransition(r.meta.status, 'archived');
    const dest = `_archive/${r.path}`;
    const meta = { ...r.meta, status: 'archived' as const, updated: isoNow() };
    await atomicWrite(resolveInVault(cfg.vault, dest), serialize(meta, r.body, r.doc), { exclusive: true });
    await fs.rm(resolveInVault(cfg.vault, r.path));
    return { meta, body: r.body, path: dest };
  });
}

async function setStatus(cfg: Config, id: string, to: Status, extra: Record<string, unknown> = {}): Promise<MemRecord> {
  return withLock(cfg.cache, async () => {
    const r = await readRecord(cfg.vault, await findPath(cfg, id, { archive: false }));
    assertTransition(r.meta.status, to);
    const meta = { ...r.meta, ...extra, status: to, updated: isoNow() } as Meta;
    if (to === 'active') {
      // all-or-nothing: fail before the record turns active, not halfway through retiring old ones
      for (const old of meta.supersedes ?? []) await findPath(cfg, old, { archive: false });
      secretCheck(serialize(meta, r.body, r.doc));
    }
    await atomicWrite(resolveInVault(cfg.vault, r.path), serialize(meta, r.body, r.doc));
    if (to === 'active') await applySupersedes(cfg, meta);
    return { meta, body: r.body, path: r.path };
  });
}
