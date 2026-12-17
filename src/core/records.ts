import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { Config } from './config.js';
import { linkTarget, stem } from './links.js';
import { withLock } from './lock.js';
import { assertSafeSegment, assertTransition, CONFIDENCE, isExpired, isoNow, newId, recordPath, today, validate, type Confidence, type Kind, type Meta, type MemRecord, type Scope, type Status } from './model.js';
import { scan } from './redact.js';
import { passOnReinforce } from './reinforce.js';
import { hasPolarityConflict, search, similarity } from './search.js';
import { recordStat } from './stats.js';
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
  topic_key?: string | null;
  evidence?: string[];
  tags?: string[];
  pinned?: boolean;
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

export type SupersedeInput = Omit<RememberInput, 'kind' | 'supersedes'> & { kind?: Kind; extraSupersedes?: string[] };

export class AmemError extends Error {
  constructor(public code: 'invalid' | 'secret' | 'not_found' | 'forbidden' | 'conflict', message: string, public details?: unknown) {
    super(message);
  }
}

export const JOURNAL_MAX_LINES = 5;
export const KNOWLEDGE_KINDS: Kind[] = ['preference', 'lesson', 'decision', 'fact'];
const CORE_KEYS = new Set(['amv', 'id', 'kind', 'title', 'status', 'scope', 'projects', 'platforms', 'hosts', 'agents', 'source', 'created', 'updated', 'confidence', 'applies_to', 'reuse_rule', 'verified_at', 'valid_until', 'topic_key', 'supersedes', 'superseded_by', 'related', 'evidence', 'tags', 'pinned', 'private', 'approved_by', 'approved_at']);
const EDITABLE = ['related', 'title', 'confidence', 'applies_to', 'reuse_rule', 'verified_at', 'valid_until', 'topic_key', 'evidence', 'tags', 'pinned', 'platforms', 'agents', 'private', 'projects', 'hosts', 'scope'] as const;
export type Patch = Partial<Omit<Pick<Meta, (typeof EDITABLE)[number]>, 'topic_key'>> & { topic_key?: string | null; body?: string };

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
  if (i.hosts?.length) return 'host';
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

// Compare the full snapshot, not `updated`: edits within a second and link-only edits share timestamps.
export function sameVersion(a: MemRecord, b: MemRecord): boolean {
  return a.path === b.path && a.body === b.body && isDeepStrictEqual(a.meta, b.meta);
}

async function checkExpected(cfg: Config, expected: MemRecord[]): Promise<void> {
  for (const before of expected) {
    const fresh = await readRecord(cfg.vault, before.path);
    if (!sameVersion(before, fresh) || isExpired(fresh.meta, today(cfg.timezone)))
      throw new AmemError('conflict', `${before.meta.id} changed or expired since planning`);
  }
}

export async function remember(cfg: Config, i: RememberInput, expected: MemRecord[] = []): Promise<MemRecord> {
  const title = i.title.trim();
  const body = i.body.trim() + '\n';
  if (i.kind === 'journal' && !i.status && body.trim().split('\n').length > JOURNAL_MAX_LINES)
    throw new AmemError('invalid', `journal body must be at most ${JOURNAL_MAX_LINES} lines; put details in an evidence file`);
  const now = isoNow(cfg.timezone);
  const clash = Object.keys(i.extra ?? {}).filter((k) => CORE_KEYS.has(k));
  if (clash.length) throw new AmemError('invalid', `extra cannot set core fields: ${clash.join(', ')}`);
  const id = i.id ?? (i.kind === 'project' ? `prj_${i.projects?.[0] ?? title}` : newId(i.kind));
  const topicKey = typeof i.topic_key === 'string' && i.topic_key.trim() ? i.topic_key.trim() : undefined;
  const meta: Meta = {
    amv: 1,
    id,
    kind: i.kind,
    title,
    status: initialStatus(i),
    scope: defaultScope(i),
    ...(i.projects?.length ? { projects: i.projects } : i.kind === 'project' ? { projects: [title] } : {}),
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
    ...(topicKey && { topic_key: topicKey }),
    ...(i.supersedes?.length && { supersedes: [...new Set(i.supersedes)] }),
    ...(i.related?.length && { related: await toWikilinks(cfg, i.related, id) }),
    ...(i.evidence?.length && { evidence: i.evidence }),
    ...(i.tags?.length && { tags: i.tags }),
    ...(i.pinned && { pinned: true }),
    ...(i.private && { private: true }),
    ...(i.byHuman && i.kind === 'preference' && { approved_by: 'human', approved_at: now }),
    ...i.extra,
  };
  const problems = validate(meta);
  if (problems.length) throw new AmemError('invalid', problems.join('; '), problems);
  secretCheck(meta.title, body, meta.topic_key, meta.applies_to, meta.reuse_rule, meta.evidence, meta.tags, meta.related, i.extra);
  const rel = recordPath(meta, cfg.host);
  return withLock(cfg.cache, async () => {
    await checkExpected(cfg, expected);
    // stable topic_key auto-supersedes existing active record(s) on the same topic/scope/chain
    if (meta.topic_key && meta.status === 'active' && !meta.supersedes?.length && (KNOWLEDGE_KINDS.includes(meta.kind) || meta.kind === 'journal')) {
      const wantKey = meta.topic_key.toLowerCase();
      const all = await scanAll(cfg);
      const prev = all.filter(
        (r) =>
          r.meta.status === 'active' &&
          r.meta.id !== meta.id &&
          r.meta.topic_key?.toLowerCase() === wantKey &&
          chainOf(r.meta.kind) === chainOf(meta.kind) &&
          sameReach(r.meta, meta),
      );
      if (prev.length) {
        meta.supersedes = prev.map((r) => r.meta.id);
        if (meta.pinned === undefined && prev.some((r) => r.meta.pinned)) meta.pinned = true;
        if (!meta.related?.length) {
          const oldTargets = new Set(prev.flatMap((o) => [o.meta.id, stem(o.path), o.path.replace(/\.md$/, '')]));
          const inherited = [...new Set(prev.flatMap((o) => o.meta.related ?? []))].filter((ref) => !oldTargets.has(linkTarget(ref)));
          if (inherited.length) meta.related = inherited;
        }
      }
    }
    if (!i.force && !i.status && KNOWLEDGE_KINDS.includes(meta.kind)) {
      const dups = await findDuplicates(cfg, meta, body);
      if (dups.length) throw new AmemError('conflict', `possible duplicates: ${dups.map((d) => `${d.id} ${d.title}`).join('; ')}; update or supersede one, or pass force`, { possible_duplicates: dups });
    }
    for (const oldId of meta.supersedes ?? []) {
      const old = await readRecord(cfg.vault, await findPath(cfg, oldId, { archive: false }));
      assertSupersedable(meta, old, { byHuman: i.byHuman });
      // Applies to explicit supersedes and topic_key alike. Only an explicit null clears a deadline.
      const expiry = old.meta.valid_until;
      if (i.valid_until === undefined && expiry && (!meta.valid_until || expiry < meta.valid_until)) meta.valid_until = expiry;
      // unstated confidence keeps the weakest predecessor's, so a rewrite cannot promote a guess to verified
      const was = old.meta.confidence;
      if (i.confidence === undefined && was && CONFIDENCE.indexOf(was) > CONFIDENCE.indexOf(meta.confidence ?? 'verified')) meta.confidence = was;
    }
    try {
      await atomicWrite(resolveInVault(cfg.vault, rel), serialize(meta, body), { exclusive: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new AmemError('conflict', `${rel} already exists`);
      throw e;
    }
    // a proposed replacement must not retire the record it replaces until it is approved
    let retired = 0;
    if (meta.status === 'active') retired = await applySupersedes(cfg, meta);
    if (meta.supersedes?.length && meta.status === 'active') {
      await passOnReinforce(cfg.cache, meta.id, meta.supersedes, cfg.timezone);
      await recordStat(cfg.cache, { updated: 1, ...(retired > 0 && { cleaned: retired }) }, cfg.timezone);
    } else if (meta.kind !== 'project' && !i.status) {
      await recordStat(cfg.cache, { created: { [cfg.agent]: 1 } }, cfg.timezone);
    }
    return { meta, body, path: rel };
  });
}

const chainOf = (k: Kind) => (k === 'journal' || k === 'project' ? k : 'knowledge');

const normList = (xs?: string[]) => [...new Set(xs ?? [])].sort().join('\0');
export const reachKey = (m: Meta) => [m.scope, ...(['projects', 'platforms', 'hosts', 'agents'] as const).map((k) => normList(m[k]))].join('\x1f');
export const sameReach = (a: Meta, b: Meta) => reachKey(a) === reachKey(b);

/**
 * Unified replacement / merge operation for both CLI and MCP.
 * Keeps reach across merged sources without silent narrowing, permits cross-kind transitions within knowledge
 * records (preference/lesson/decision/fact), and blocks agent supersede of project cards or private records.
 */
export async function supersede(cfg: Config, oldIds: string[], input: SupersedeInput, expected: MemRecord[] = []): Promise<MemRecord> {
  const ids = [...new Set([...oldIds, ...(input.extraSupersedes ?? [])])];
  if (!ids.length) throw new AmemError('invalid', 'pass old_id or old_ids');
  const olds = await Promise.all(ids.map((id) => get(cfg, id)));
  for (const o of olds) {
    if (o.meta.kind === 'project' && !input.byHuman) throw new AmemError('forbidden', `${o.meta.id} is a project card; update the card instead of superseding it`);
    if (o.meta.private && !input.byHuman) throw new AmemError('forbidden', `${o.meta.id} is private; only a human can supersede it`);
  }
  const chains = new Set(olds.map((o) => chainOf(o.meta.kind)));
  if (chains.size > 1) throw new AmemError('invalid', `cannot merge records from different chains (${[...new Set(olds.map((o) => o.meta.kind))].join(', ')})`);

  const kinds = [...new Set(olds.map((o) => o.meta.kind))];
  let kind: Kind;
  if (input.kind) kind = input.kind;
  else if (kinds.length === 1) kind = kinds[0];
  else throw new AmemError('invalid', `old_ids have mixed kinds (${kinds.join(', ')}); pass kind explicitly`);

  const union = (k: 'projects' | 'platforms' | 'hosts' | 'agents' | 'tags' | 'evidence') => {
    const u = [...new Set(olds.flatMap((o) => o.meta[k] ?? []))];
    return u.length ? u : undefined;
  };
  const scopes = [...new Set(olds.map((o) => o.meta.scope))];
  let scope: Scope;
  if (input.scope) scope = input.scope;
  else if (scopes.includes('global')) scope = 'global';
  else if (scopes.length === 1) scope = scopes[0];
  else throw new AmemError('invalid', `old_ids have mixed scopes (${scopes.join(', ')}); pass scope explicitly so reach is not silently narrowed`);

  // inherit reach fields compatible with the target scope; explicit widening to global does not drag old project/host filters along
  const projects = input.projects ?? (scope === 'project' ? union('projects') : undefined);
  const platforms = input.platforms ?? (scope === 'platform' || scope === 'project' ? union('platforms') : undefined);
  const hosts = input.hosts ?? (scope === 'host' ? union('hosts') : undefined);
  const agents = input.agents ?? (olds.every((o) => o.meta.agents?.length) ? union('agents') : undefined);

  // preserve provenance and graph links from merged sources when the caller did not replace them
  const oldTargets = new Set(olds.flatMap((o) => [o.meta.id, stem(o.path), o.path.replace(/\.md$/, '')]));
  const inheritedRelated = [...new Set(olds.flatMap((o) => o.meta.related ?? []))].filter((ref) => !oldTargets.has(linkTarget(ref)));
  const verifiedDates = olds.map((o) => o.meta.verified_at).filter((d): d is string => typeof d === 'string').sort();
  const oldTopicKeys = [...new Set(olds.map((o) => o.meta.topic_key).filter((k): k is string => typeof k === 'string' && k.trim() !== ''))];
  const topic_key = input.topic_key === null ? undefined : (input.topic_key ?? (oldTopicKeys.length === 1 ? oldTopicKeys[0] : undefined));

  return remember(cfg, {
    ...input,
    kind,
    scope,
    projects,
    platforms,
    hosts,
    agents,
    topic_key,
    tags: input.tags ?? union('tags'),
    evidence: input.evidence ?? union('evidence'),
    related: input.related ?? (inheritedRelated.length ? inheritedRelated : undefined),
    verified_at: input.verified_at ?? (kind === 'fact' ? verifiedDates[0] : undefined),
    pinned: input.pinned ?? (olds.some((o) => o.meta.pinned) ? true : undefined),
    supersedes: olds.map((o) => o.meta.id),
  }, expected);
}

/** A replacement takes over a live record of a compatible kind; anything else forks the chain or retires the wrong record. */
function assertSupersedable(meta: Meta, old: MemRecord, { byHuman = false } = {}): void {
  const id = old.meta.id;
  if (old.meta.status === 'superseded') throw new AmemError('conflict', `${id} is already superseded by ${old.meta.superseded_by}; supersede that one`);
  if (old.meta.status !== 'active' && old.meta.status !== 'proposed') throw new AmemError('conflict', `${id} is ${old.meta.status}`);
  if (old.meta.kind === 'project' && !byHuman) throw new AmemError('forbidden', `${id} is a project card; update the card instead of superseding it`);
  if (old.meta.private && !byHuman) throw new AmemError('forbidden', `${id} is private; only a human can supersede it`);
  // journal and project cards are their own chains; facts, lessons, decisions and preferences may turn into one another
  if (chainOf(old.meta.kind) !== chainOf(meta.kind)) throw new AmemError('invalid', `${id} is a ${old.meta.kind}; a ${meta.kind} cannot supersede it`);
  if (meta.kind === 'journal' && old.meta.projects?.[0] !== meta.projects?.[0]) throw new AmemError('invalid', `${id} belongs to project ${old.meta.projects?.[0]}, not ${meta.projects?.[0]}`);
}

const DUP_THRESHOLD = 0.5;
const normTitle = (s: string) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

export async function findDuplicates(cfg: Config, meta: Pick<Meta, 'kind' | 'title' | 'supersedes' | 'projects'>, body: string): Promise<{ id: string; title: string; similarity: number }[]> {
  const all = await scanAll(cfg);
  const text = `${meta.title}\n${body}`;
  const seen = new Map<string, { id: string; title: string; similarity: number }>();
  const wantTitle = normTitle(meta.title);
  // Tier-0: exact normalized title match across active knowledge records (even if body was rephrased)
  if (wantTitle.length >= 4) {
    for (const r of all) {
      if (r.meta.status !== 'active' || !KNOWLEDGE_KINDS.includes(r.meta.kind) || meta.supersedes?.includes(r.meta.id)) continue;
      if (normTitle(r.meta.title) === wantTitle) seen.set(r.meta.id, { id: r.meta.id, title: r.meta.title, similarity: 1 });
    }
  }
  for (const h of await search(cfg, { text, kinds: KNOWLEDGE_KINDS, projectId: meta.projects?.[0], limit: 4 }, all)) {
    if (meta.supersedes?.includes(h.id) || seen.has(h.id)) continue;
    const r = all.find((x) => x.meta.id === h.id)!;
    const other = `${r.meta.title}\n${r.body}`;
    if (hasPolarityConflict(text, other)) continue;
    const sim = similarity(text, other);
    if (sim >= DUP_THRESHOLD) seen.set(h.id, { id: h.id, title: h.title, similarity: Math.round(sim * 100) / 100 });
  }
  return [...seen.values()].sort((a, b) => b.similarity - a.similarity).slice(0, 3);
}

async function applySupersedes(cfg: Config, meta: Meta): Promise<number> {
  let retired = 0;
  for (const old of meta.supersedes ?? []) {
    const r = await readRecord(cfg.vault, await findPath(cfg, old, { archive: false }));
    if (r.meta.status === 'superseded' || r.meta.status === 'archived') continue;
    await atomicWrite(resolveInVault(cfg.vault, r.path), serialize({ ...r.meta, status: 'superseded', superseded_by: meta.id, updated: isoNow(cfg.timezone) }, r.body, r.doc));
    retired++;
  }
  return retired;
}

export async function update(cfg: Config, id: string, patch: Patch, { byHuman = false, expected = [] as MemRecord[] } = {}): Promise<MemRecord> {
  if (!Object.keys(patch).length) throw new AmemError('invalid', 'nothing to update');
  const bad = Object.keys(patch).filter((k) => k !== 'body' && !(EDITABLE as readonly string[]).includes(k));
  if (bad.length) throw new AmemError('invalid', `not editable: ${bad.join(', ')} (use supersede/archive/approve)`);
  return withLock(cfg.cache, async () => {
    await checkExpected(cfg, expected);
    const r = await readRecord(cfg.vault, await findPath(cfg, id, { archive: false }));
    if (r.meta.status !== 'active' && r.meta.status !== 'proposed') throw new AmemError('forbidden', `${id} is ${r.meta.status}`);
    // trust boundary: an approved preference or private record changes only by a human or through a new proposal
    // links only add graph edges, never change what a record says, so any agent may add them
    const linkOnly = Object.keys(patch).every((k) => k === 'related');
    if (r.meta.private && !byHuman && !linkOnly) throw new AmemError('forbidden', `${id} is private; only a human can edit it`);
    if (r.meta.kind === 'preference' && r.meta.status === 'active' && !byHuman && !linkOnly)
      throw new AmemError('forbidden', `${id} is an approved preference; propose a replacement with supersedes instead`);
    // agents only edit their own notes; correcting someone else's goes through supersede so history survives
    if (!byHuman && !linkOnly && r.meta.source.agent !== cfg.agent)
      throw new AmemError('forbidden', `${id} was written by ${r.meta.source.agent}; use supersede to correct it`);
    // journal and project files live under projects/<projects[0]>/; mutating projects/scope in place would strand the file
    if ((r.meta.kind === 'journal' || r.meta.kind === 'project') && (patch.projects !== undefined || patch.scope !== undefined))
      throw new AmemError('invalid', `${r.meta.kind} cannot change scope or projects via update`);
    const { body: newBody, ...fields } = patch;
    if (fields.related) fields.related = [...new Set([...(r.meta.related ?? []), ...(await toWikilinks(cfg, fields.related, id))])];
    // a link is not an edit of the content: keep `updated` meaning "the author last changed it"
    const meta = { ...r.meta, ...fields, ...(!linkOnly && { updated: isoNow(cfg.timezone) }) } as Meta;
    if (fields.topic_key !== undefined && !fields.topic_key?.trim()) {
      delete meta.topic_key;
      r.doc.delete('topic_key');
    } else if (typeof fields.topic_key === 'string') meta.topic_key = fields.topic_key.trim();
    const body = newBody === undefined ? r.body : newBody.trim() + '\n';
    if (r.meta.kind === 'journal' && newBody !== undefined && body.trim().split('\n').length > JOURNAL_MAX_LINES)
      throw new AmemError('invalid', `journal body must be at most ${JOURNAL_MAX_LINES} lines; put details in an evidence file`);
    const problems = validate(meta);
    if (problems.length) throw new AmemError('invalid', problems.join('; '), problems);
    secretCheck(meta.title, body, meta.applies_to, meta.reuse_rule, meta.evidence, meta.tags, meta.related);
    await atomicWrite(resolveInVault(cfg.vault, r.path), serialize(meta, body, r.doc));
    if (!linkOnly) await recordStat(cfg.cache, { updated: 1 }, cfg.timezone);
    return { meta, body, path: r.path };
  });
}

export async function approve(cfg: Config, id: string): Promise<MemRecord> {
  return setStatus(cfg, id, 'active', { approved_by: 'human', approved_at: isoNow(cfg.timezone) });
}

/** Archive = move under `_archive/` keeping the relative path; recoverable by moving it back. */
export async function archive(cfg: Config, id: string): Promise<MemRecord> {
  return withLock(cfg.cache, async () => {
    const r = await readRecord(cfg.vault, await findPath(cfg, id, { archive: false }));
    assertTransition(r.meta.status, 'archived');
    const dest = `_archive/${r.path}`;
    const meta = { ...r.meta, status: 'archived' as const, updated: isoNow(cfg.timezone) };
    await atomicWrite(resolveInVault(cfg.vault, dest), serialize(meta, r.body, r.doc), { exclusive: true });
    await fs.rm(resolveInVault(cfg.vault, r.path));
    if (r.meta.status === 'active' || r.meta.status === 'proposed') await recordStat(cfg.cache, { cleaned: 1 }, cfg.timezone);
    return { meta, body: r.body, path: dest };
  });
}

async function setStatus(cfg: Config, id: string, to: Status, extra: Record<string, unknown> = {}): Promise<MemRecord> {
  return withLock(cfg.cache, async () => {
    const r = await readRecord(cfg.vault, await findPath(cfg, id, { archive: false }));
    assertTransition(r.meta.status, to);
    const meta = { ...r.meta, ...extra, status: to, updated: isoNow(cfg.timezone) } as Meta;
    if (to === 'active') {
      // all-or-nothing: validate every superseded target before activating, not halfway through retiring old ones
      for (const old of meta.supersedes ?? [])
        assertSupersedable(meta, await readRecord(cfg.vault, await findPath(cfg, old, { archive: false })), { byHuman: true });
      secretCheck(serialize(meta, r.body, r.doc));
    }
    await atomicWrite(resolveInVault(cfg.vault, r.path), serialize(meta, r.body, r.doc));
    if (to === 'active') {
      const retired = await applySupersedes(cfg, meta);
      if (meta.supersedes?.length) {
        await passOnReinforce(cfg.cache, meta.id, meta.supersedes, cfg.timezone);
        if (retired > 0) await recordStat(cfg.cache, { cleaned: retired }, cfg.timezone);
      }
    }
    return { meta, body: r.body, path: r.path };
  });
}
