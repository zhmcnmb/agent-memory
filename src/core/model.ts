import { randomBytes } from 'node:crypto';

export const KINDS = ['preference', 'lesson', 'decision', 'fact', 'journal', 'project'] as const;
export type Kind = (typeof KINDS)[number];
export const STATUSES = ['proposed', 'active', 'superseded', 'archived'] as const;
export type Status = (typeof STATUSES)[number];
export const SCOPES = ['global', 'project', 'platform', 'host'] as const;
export type Scope = (typeof SCOPES)[number];
export const CONFIDENCE = ['verified', 'inferred', 'unverified'] as const;
export type Confidence = (typeof CONFIDENCE)[number];

const PREFIX: Record<Kind, string> = { preference: 'pref', lesson: 'les', decision: 'dec', fact: 'fct', journal: 'jnl', project: 'prj' };

/** AMV-Spec v1 frontmatter. Unknown keys are allowed and must survive a round trip. */
export interface Meta {
  amv: 1;
  id: string;
  kind: Kind;
  title: string;
  status: Status;
  scope: Scope;
  projects?: string[];
  platforms?: string[];
  hosts?: string[];
  agents?: string[];
  source: { agent: string; host: string };
  created: string;
  updated?: string;
  confidence?: Confidence;
  applies_to?: string;
  reuse_rule?: string;
  verified_at?: string;
  valid_until?: string | null;
  /** stable key for evolving topics; writing again in the same scope auto-supersedes the previous active entry */
  topic_key?: string;
  /** links to other records as Obsidian wikilinks `[[file stem]]`, so the vault graph shows them */
  related?: string[];
  supersedes?: string[];
  superseded_by?: string | null;
  evidence?: string[];
  tags?: string[];
  pinned?: boolean;
  private?: boolean;
  [key: string]: unknown;
}

export interface MemRecord {
  meta: Meta;
  body: string;
  /** vault-relative path with forward slashes */
  path: string;
}

const B32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function ulid(now = Date.now()): string {
  let t = '';
  for (let i = 0, n = now; i < 10; i++, n = Math.floor(n / 32)) t = B32[n % 32] + t;
  const r = randomBytes(16);
  let s = '';
  for (let i = 0; i < 16; i++) s += B32[r[i] % 32];
  return t + s;
}

export function newId(kind: Kind, now = Date.now()): string {
  return `${PREFIX[kind]}_${ulid(now)}`;
}

/** UTC offset in minutes of `tz` (IANA name) at `d`; the process zone when tz is unset. */
function offsetMinutes(d: Date, tz?: string): number {
  if (!tz) return -d.getTimezoneOffset();
  const p = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' })
      .formatToParts(d)
      .map((x) => [x.type, x.value]),
  );
  return Math.round((Date.UTC(+p.year, +p.month - 1, +p.day, +p.hour, +p.minute, +p.second) - Math.floor(d.getTime() / 1000) * 1000) / 60_000);
}

/** UTC offset as `+08:00` in the vault zone (config `timezone`). */
export function tzSuffix(tz?: string, d = new Date()): string {
  const off = offsetMinutes(d, tz);
  const p = (n: number) => String(Math.trunc(Math.abs(n))).padStart(2, '0');
  return `${off >= 0 ? '+' : '-'}${p(off / 60)}:${p(off % 60)}`;
}

/** ISO 8601 in the vault zone, e.g. 2026-12-11T13:30:00+08:00: every host writes the same calendar date for the same instant. */
export function isoNow(tz?: string, d = new Date()): string {
  return new Date(d.getTime() + offsetMinutes(d, tz) * 60_000).toISOString().slice(0, 19) + tzSuffix(tz, d);
}

/** Local noon of a calendar date in the vault zone, for imports that only know the day: the offset is that day's, not today's (DST). */
export function noonOn(date: string, tz?: string): string {
  const guess = new Date(`${date}T12:00:00Z`);
  return `${date}T12:00:00${tzSuffix(tz, new Date(guess.getTime() - offsetMinutes(guess, tz) * 60_000))}`;
}

const RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i;

/** One path segment that is safe on Windows and Linux; throws on anything else. */
export function assertSafeSegment(s: string, what: string): string {
  if (!s || s.length > 64 || /[<>:"/\\|?*\x00-\x1f]/.test(s) || /^[. ]|[. ]$/.test(s) || RESERVED.test(s) || s === '..')
    throw new Error(`invalid ${what}: ${JSON.stringify(s)}`);
  return s;
}

export function slug(title: string): string {
  const s = title
    .replace(/[<>:"/\\|?*\x00-\x1f#^[\]]/g, ' ')
    .trim()
    .replace(/\s+/g, '-')
    .slice(0, 40)
    .replace(/^[-. ]+|[-. ]+$/g, '');
  return s || 'untitled';
}

/** Vault-relative path for a record (invariant 3: host + ULID make new names collision-free). */
export function recordPath(meta: Meta, host: string): string {
  if (meta.kind === 'project') return `projects/${assertSafeSegment(projectOf(meta), 'project id')}/project.md`;
  const date = meta.created.slice(0, 10).replaceAll('-', '');
  const name = `${date}-${assertSafeSegment(host, 'host')}-${meta.id.slice(-8)}-${slug(meta.title)}.md`;
  if (meta.kind === 'journal') return `projects/${assertSafeSegment(projectOf(meta), 'project id')}/journal/${name}`;
  return `${meta.kind === 'preference' ? 'preferences' : meta.kind + 's'}/${name}`;
}

function projectOf(meta: Meta): string {
  const p = meta.projects?.[0];
  if (!p) throw new Error(`${meta.kind} needs projects[0]`);
  return p;
}

const TZ_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

export function validTopicKey(v: unknown): boolean {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s || s.length > 128) return false;
  if (/[\s\x00-\x1f<>:"\\|?*]/.test(s) || s.startsWith('/') || s.endsWith('/') || s.includes('..') || s.includes('//')) return false;
  return true;
}

/** Returns a list of problems; empty means valid. */
export function validate(m: Partial<Meta>): string[] {
  const e: string[] = [];
  const str = (k: keyof Meta) => typeof m[k] === 'string' && (m[k] as string).trim() !== '';
  const arr = (k: keyof Meta) => m[k] === undefined || m[k] === null || (Array.isArray(m[k]) && (m[k] as unknown[]).every((x) => typeof x === 'string'));
  if (m.amv !== 1) e.push('amv must be 1');
  if (!str('id')) e.push('id required');
  if (!KINDS.includes(m.kind as Kind)) e.push(`kind must be one of ${KINDS.join('|')}`);
  else if (str('id') && !m.id!.startsWith(PREFIX[m.kind!] + '_')) e.push(`id must start with ${PREFIX[m.kind!]}_`);
  if (!str('title')) e.push('title required');
  if (!STATUSES.includes(m.status as Status)) e.push(`status must be one of ${STATUSES.join('|')}`);
  if (!SCOPES.includes(m.scope as Scope)) e.push(`scope must be one of ${SCOPES.join('|')}`);
  if (!m.source || typeof m.source.agent !== 'string' || typeof m.source.host !== 'string') e.push('source.agent and source.host required');
  const day = (v: unknown) => {
    if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) return false;
    const [y, mo, d] = v.split('-').map(Number);
    const t = new Date(Date.UTC(y, mo - 1, d));
    return t.getUTCMonth() === mo - 1 && t.getUTCDate() === d;
  };
  if (m.valid_until != null && !day(m.valid_until)) e.push('valid_until must be a real date YYYY-MM-DD');
  if (m.topic_key != null && !validTopicKey(m.topic_key)) e.push('topic_key must be a compact slash/dash key (1-128 chars, no spaces or ..)');
  const ts = (v: unknown) => {
    if (typeof v !== 'string' || !TZ_ISO.test(v) || Number.isNaN(Date.parse(v))) return false;
    const [y, mo, d] = v.slice(0, 10).split('-').map(Number);
    const day = new Date(Date.UTC(y, mo - 1, d)); // rejects 2026-02-30 instead of rolling over
    return day.getUTCMonth() === mo - 1 && day.getUTCDate() === d;
  };
  if (!ts(m.created)) e.push('created must be a valid ISO 8601 time with offset');
  if (m.updated != null && !ts(m.updated)) e.push('updated must be a valid ISO 8601 time with offset');
  if (m.confidence != null && !CONFIDENCE.includes(m.confidence)) e.push(`confidence must be one of ${CONFIDENCE.join('|')}`);
  for (const k of ['projects', 'platforms', 'hosts', 'agents', 'supersedes', 'evidence', 'tags', 'related'] as const) if (!arr(k)) e.push(`${k} must be a list of strings`);
  if ((m.scope === 'project' || m.kind === 'journal' || m.kind === 'project') && !m.projects?.length) e.push('projects required for this scope/kind');
  if ((m.kind === 'journal' || m.kind === 'project') && m.scope !== 'project') e.push(`${m.kind} must have scope=project`);
  if (m.scope === 'platform' && !m.platforms?.length) e.push('platforms required when scope=platform');
  if (m.scope === 'host' && !m.hosts?.length) e.push('hosts required when scope=host');
  if ((m.status === 'active' || m.status === 'proposed') && m.scope === 'global' && (m.projects?.length || m.platforms?.length || m.hosts?.length))
    e.push('scope=global cannot also set projects, platforms or hosts (use scope=project/platform/host or clear them)');
  if (m.kind === 'fact' && !day(m.verified_at)) e.push('fact needs verified_at (a real date YYYY-MM-DD)');
  if (m.pinned != null && typeof m.pinned !== 'boolean') e.push('pinned must be boolean');
  if (m.private != null && typeof m.private !== 'boolean') e.push('private must be boolean');
  return e;
}

/** Whether a record is visible for the given project, project platforms, and host. */
export function recordInScope(r: MemRecord, projectId: string | null, platforms: string[], host: string): boolean {
  const m = r.meta;
  switch (m.scope) {
    case 'global': return true;
    case 'project': return !!projectId && !!m.projects?.includes(projectId);
    case 'platform': return !!m.platforms?.some((p) => platforms.includes(p));
    case 'host': return !!m.hosts?.includes(host);
  }
}

/** Local calendar date, the unit of valid_until / verified_at. */
export const today = (tz?: string, d = new Date()) => isoNow(tz, d).slice(0, 10);
export const STALE_DAYS = 90;
/** valid_until is the last day it holds */
export const isExpired = (m: Meta, d: string) => !!m.valid_until && m.valid_until < d;
/** a fact not re-verified for STALE_DAYS should be checked before reuse */
export const isStale = (m: Meta, d: string) => m.kind === 'fact' && !!m.verified_at && Date.parse(d) - Date.parse(m.verified_at.slice(0, 10)) > STALE_DAYS * 86_400_000; // calendar days, like isExpired

const NEXT: Record<Status, Status[]> = {
  proposed: ['active', 'superseded', 'archived'],
  active: ['superseded', 'archived'],
  superseded: ['archived'],
  archived: [],
};

export function assertTransition(from: Status, to: Status): void {
  if (!NEXT[from].includes(to)) throw new Error(`status ${from} -> ${to} not allowed`);
}
