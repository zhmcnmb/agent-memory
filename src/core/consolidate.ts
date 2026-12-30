import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { byNewest } from './journal.js';
import { buildGraph } from './links.js';
import { withLock } from './lock.js';
import { isExpired, isoNow, isStale, today, type Kind, type MemRecord } from './model.js';
import { sameVersion } from './records.js';
import { search } from './search.js';
import { atomicWrite, parseJson, scanAll } from './vault.js';

/** Like a persona refresh every N memories: unattended writes pile up, so an agent folds them together periodically. */
export const NEW_TRIGGER = 20;
/** Global preferences are injected everywhere; keep them well under the smallest brief budget (codex 4500). */
export const PREF_CHARS_TRIGGER = 2700;
export const JOURNAL_PILEUP_TRIGGER = 10;
export const DEFAULT_KEEP_JOURNALS = 10;
export const DEFAULT_JOURNAL_ARCHIVE_DAYS = 30;
export const DEFAULT_EXPIRED_ARCHIVE_DAYS = 14;
export const DEFAULT_INTERVAL_DAYS = 7;
export const OVERVIEW_KNOWLEDGE_TRIGGER = 20;
const OVERVIEW_STALE_NEW = 5;
const MERGEABLE: Kind[] = ['preference', 'lesson', 'decision', 'fact'];

const firstPara = (body: string, max: number) => {
  const p = body.trim().split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ');
  return p.length > max ? p.slice(0, max - 1) + '…' : p;
};

const normCompact = (s: string) => s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');

/** True when a record was human-approved or pinned and should not be rewritten automatically. */
export const isFixed = (r: MemRecord) => r.meta.pinned === true || r.meta.approved_by === 'human';

/** True when `body` already conveys `title` so prepending `title：` would just duplicate tokens in every brief. */
function titleCoveredBy(title: string, body: string): boolean {
  const nt = normCompact(title);
  const nb = normCompact(body);
  if (!nt || !nb) return false;
  if (nb.startsWith(nt)) return true;
  const units = [...new Set([...(title.match(/[\u3400-\u9fff\uf900-\ufaff]/g) ?? []), ...(title.toLowerCase().match(/[a-z0-9]{2,}/g) ?? [])])];
  if (units.length < 3) return false;
  const bl = body.toLowerCase();
  const hit = units.filter((u) => bl.includes(u)).length;
  return hit / units.length >= 0.65;
}

/** The exact line brief injects for a preference (omits redundant `title：` prefix when the first sentence already covers it). */
export const prefLine = (r: MemRecord) => {
  const p = firstPara(r.body, 300);
  if (!p) return `- ${r.meta.title}`;
  return titleCoveredBy(r.meta.title, p) ? `- ${p}` : `- ${r.meta.title}：${p}`;
};

const specPath = (cfg: Pick<Config, 'vault'>) => path.join(cfg.vault, '.amv.json');

async function readSpec(cfg: Pick<Config, 'vault'>, { strict = false } = {}): Promise<Record<string, unknown>> {
  const f = specPath(cfg);
  if (!existsSync(f)) return {};
  try {
    const j = parseJson(await fs.readFile(f, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>;
    throw new Error('.amv.json must be a JSON object');
  } catch (e) {
    if (strict) throw e;
    return {}; // corrupt .amv.json must not take down brief; lint/doctor report it
  }
}

export interface Due {
  due: boolean;
  reasons: string[];
  since: string | null;
  added: number;
  globalPrefChars: number;
}

export function daysBetween(olderYmd: string, newerYmd: string): number {
  const a = Date.parse(`${olderYmd.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${newerYmd.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.floor((b - a) / 86_400_000);
}

/** Active non-fixed/non-private/non-project records past `valid_until + expiredArchiveDays`, eligible for deterministic cold-archiving. */
export function archivableExpired(all: MemRecord[], d0: string, expiredArchiveDays = DEFAULT_EXPIRED_ARCHIVE_DAYS): MemRecord[] {
  return all.filter(
    (r) =>
      r.meta.status === 'active' &&
      r.meta.kind !== 'project' &&
      !r.meta.private &&
      !isFixed(r) &&
      !!r.meta.valid_until &&
      daysBetween(r.meta.valid_until, d0) > expiredArchiveDays,
  );
}

/** Excess active non-fixed/non-private project journals beyond the newest `keepJournals` and older than `journalArchiveDays`. */
export function archivableJournals(
  all: MemRecord[],
  nowMs = Date.now(),
  keepJournals = DEFAULT_KEEP_JOURNALS,
  journalArchiveDays = DEFAULT_JOURNAL_ARCHIVE_DAYS,
): MemRecord[] {
  const byProj = new Map<string, MemRecord[]>();
  for (const r of all) {
    if (r.meta.kind !== 'journal' || r.meta.status !== 'active' || r.meta.private || isFixed(r)) continue;
    const p = r.meta.projects?.[0] ?? '';
    if (!p) continue;
    const list = byProj.get(p) ?? [];
    list.push(r);
    byProj.set(p, list);
  }
  const cut = nowMs - journalArchiveDays * 86_400_000;
  const out: MemRecord[] = [];
  for (const list of byProj.values()) {
    list.sort(byNewest);
    for (const r of list.slice(keepJournals)) {
      const createdMs = Date.parse(r.meta.created);
      if (!Number.isNaN(createdMs) && createdMs < cut) out.push(r);
    }
  }
  return out;
}

type PlanConfig = Pick<Config, 'vault' | 'timezone'> & Partial<Pick<Config, 'cache' | 'lang' | 'consolidate'>>;

export async function consolidationDue(cfg: PlanConfig, all?: MemRecord[], nowMs = Date.now()): Promise<Due> {
  return (await inspectWindow(cfg, all ?? await scanAll(cfg), nowMs)).due;
}

async function inspectWindow(cfg: PlanConfig, all: MemRecord[], nowMs: number) {
  const d0 = today(cfg.timezone, new Date(nowMs));
  const spec = await readSpec(cfg);
  const since = (spec.consolidated_at as string | undefined) ?? null;
  const t0 = since ? Date.parse(since) : 0;
  const pending = new Set(Array.isArray(spec.consolidation_pending) ? spec.consolidation_pending : []);
  const boundary = new Set(Array.isArray(spec.consolidated_boundary) ? spec.consolidated_boundary : []);
  const unprocessed = (r: MemRecord) => {
    const created = Date.parse(r.meta.created);
    return pending.has(r.meta.id) || created > t0 || (created === t0 && !boundary.has(r.meta.id));
  };
  // what brief would inject: expired and private records do not count
  const liveAll = all.filter((r) => r.meta.status === 'active' && MERGEABLE.includes(r.meta.kind) && !r.meta.private);
  const live = liveAll.filter((r) => !isExpired(r.meta, d0));
  const additions = live.filter(unprocessed);
  const added = additions.length;
  const addedJournalRecs = all
    .filter((r) => r.meta.status === 'active' && r.meta.kind === 'journal' && !r.meta.private && unprocessed(r))
    .sort(byNewest);
  const addedJournals = addedJournalRecs.length;
  const globalPrefs = live.filter((r) => r.meta.kind === 'preference' && r.meta.scope === 'global');
  const globalPrefChars = globalPrefs.reduce((n, r) => n + prefLine(r).length + 1, 0);
  const shortenableGlobalPrefs = globalPrefs.filter((r) => !isFixed(r) && firstPara(r.body, 1000).length > 150);
  const intervalDays = cfg.consolidate?.intervalDays ?? DEFAULT_INTERVAL_DAYS;
  const intervalElapsed = !since || (intervalDays > 0 && nowMs - t0 >= intervalDays * 86_400_000);
  // Only trigger on global preference length when at least one non-fixed long preference exists and either it is new since `since` or the periodic interval elapsed.
  const prefNeedsPass =
    globalPrefChars > PREF_CHARS_TRIGGER &&
    shortenableGlobalPrefs.length > 0 &&
    (intervalElapsed || shortenableGlobalPrefs.some(unprocessed));
  const expiredArchiveDays = cfg.consolidate?.expiredArchiveDays ?? DEFAULT_EXPIRED_ARCHIVE_DAYS;
  const keepJournals = cfg.consolidate?.keepJournals ?? DEFAULT_KEEP_JOURNALS;
  const journalArchiveDays = cfg.consolidate?.journalArchiveDays ?? DEFAULT_JOURNAL_ARCHIVE_DAYS;
  // Keep due triggers strictly aligned with what `maintain()` can clear so unattended runs never spin every 6 hours.
  const expiredArchivableCount = archivableExpired(all, d0, expiredArchiveDays).length;
  const journalArchivableProjects = new Set(archivableJournals(all, nowMs, keepJournals, journalArchiveDays).map((r) => r.meta.projects?.[0] ?? '')).size;
  const en = cfg.lang === 'en';
  const reasons: string[] = [];
  if (added >= NEW_TRIGGER) reasons.push(en ? `${added} new records` : `新增 ${added} 条`);
  if (prefNeedsPass) reasons.push(en ? `global preferences ${globalPrefChars} chars` : `全局偏好 ${globalPrefChars} 字符`);
  if (since && intervalDays > 0 && nowMs - t0 >= intervalDays * 86_400_000 && added + addedJournals >= 1) {
    const days = Math.floor((nowMs - t0) / 86_400_000);
    reasons.push(en ? `${days}d since last consolidation` : `距上次整理已 ${days} 天`);
  }
  if (expiredArchivableCount > 0) reasons.push(en ? `${expiredArchivableCount} expired ready to archive` : `${expiredArchivableCount} 条过期可归档`);
  if (journalArchivableProjects > 0) reasons.push(en ? `${journalArchivableProjects} projects with archivable old journals` : `${journalArchivableProjects} 个项目有旧 journal 可归档`);
  return { due: { due: reasons.length > 0, reasons, since, added, globalPrefChars }, additions, addedJournals: addedJournalRecs };
}

export interface PlanItem {
  id: string;
  kind: string;
  title: string;
  agent: string;
  scope: string;
  head: string;
  fixed?: true;
  /** BM25 neighbours across mergeable kinds (with project aliases & boost); lexical similarity misses paraphrases, so the agent judges */
  neighbors: { id: string; kind: Kind; title: string; score: number }[];
}

export interface JournalPileup { project: string; active: number; olderThan30d: number }
export interface RecentJournal { id: string; project: string; title: string; created: string }
export interface StaleOverview { project: string; id: string; activeKnowledge: number; currentLines: number; newSinceUpdate: number }
export interface PromotionCandidate {
  id: string;
  kind: Kind;
  title: string;
  action: 'promote_rules';
  reason: string;
}

/** Records added since the last consolidation, each with its likely duplicates, for an agent to merge with amem_supersede. */
type Ref = { id: string; title: string };
export async function consolidationPlan(
  cfg: Pick<Config, 'vault' | 'timezone'> & { cache?: string; lang?: Config['lang']; consolidate?: Config['consolidate'] },
  all?: MemRecord[],
): Promise<
  Due & {
    items: PlanItem[];
    longPreferences: (Ref & { chars: number; fixed?: true })[];
    expired: (Ref & { valid_until: string })[];
    staleFacts: (Ref & { verified_at: string })[];
    journalPileup: JournalPileup[];
    recentJournals: RecentJournal[];
    staleOverviews: StaleOverview[];
    promotionCandidates: PromotionCandidate[];
  }
> {
  all ??= await scanAll(cfg);
  const { due, additions, addedJournals } = await inspectWindow(cfg, all, Date.now());
  const d0 = today(cfg.timezone);
  const live = all.filter((r) => r.meta.status === 'active' && MERGEABLE.includes(r.meta.kind) && !r.meta.private);
  // keep active project cards in the search pool so project aliases resolve during neighbor lookup
  const pool = all.filter((r) => r.meta.status === 'active' && !r.meta.private && (MERGEABLE.includes(r.meta.kind) || r.meta.kind === 'project'));
  const items: PlanItem[] = [];
  for (const r of additions) {
    const hits = await search(
      cfg as Config,
      { text: `${r.meta.title}\n${firstPara(r.body, 300)}`, kinds: MERGEABLE, projectId: r.meta.projects?.[0], limit: 4 },
      pool,
    );
    items.push({
      id: r.meta.id,
      kind: r.meta.kind,
      title: r.meta.title,
      agent: r.meta.source.agent,
      scope: r.meta.scope === 'project' ? `project:${r.meta.projects?.join(',')}` : r.meta.scope,
      head: firstPara(r.body, 150),
      ...(isFixed(r) && { fixed: true as const }),
      neighbors: hits.filter((h) => h.id !== r.meta.id).slice(0, 3).map((h) => ({ id: h.id, kind: h.kind, title: h.title, score: h.score })),
    });
  }
  const longPreferences = live
    .filter((r) => r.meta.kind === 'preference' && !isExpired(r.meta, d0) && firstPara(r.body, 1000).length > 150)
    .map((r) => ({ id: r.meta.id, title: r.meta.title, chars: firstPara(r.body, 1000).length, ...(isFixed(r) && { fixed: true as const }) }));
  // still active but past valid_until / unverified for 90 days: renew, supersede or archive
  const expired = live.filter((r) => isExpired(r.meta, d0)).map((r) => ({ id: r.meta.id, title: r.meta.title, valid_until: r.meta.valid_until! }));
  const staleFacts = live.filter((r) => isStale(r.meta, d0)).map((r) => ({ id: r.meta.id, title: r.meta.title, verified_at: r.meta.verified_at! }));

  // active journals piling up per project: remind the agent to distill reusable lessons or supersede stale task threads
  const cut30d = Date.now() - 30 * 86_400_000;
  const byProj = new Map<string, { active: number; olderThan30d: number }>();
  for (const r of all) {
    if (r.meta.kind !== 'journal' || r.meta.status !== 'active' || r.meta.private) continue;
    const p = r.meta.projects?.[0] ?? '(unknown)';
    const cur = byProj.get(p) ?? { active: 0, olderThan30d: 0 };
    cur.active++;
    if ((Date.parse(r.meta.created) || 0) < cut30d) cur.olderThan30d++;
    byProj.set(p, cur);
  }
  const journalPileup: JournalPileup[] = [...byProj.entries()]
    .filter(([, c]) => c.active >= JOURNAL_PILEUP_TRIGGER)
    .map(([project, c]) => ({ project, ...c }))
    .sort((a, b) => b.active - a.active);

  // 1) stable, highly connected global rules/lessons -> rules/ (AGENTS.md)
  const g = buildGraph(all, d0);
  const promotionCandidates: PromotionCandidate[] = [];
  for (const r of live) {
    if (isExpired(r.meta, d0) || r.meta.scope !== 'global') continue;
    const deg = g.neighbors(r.meta.id).length;
    if (r.meta.kind === 'preference' && (deg >= 2 || r.meta.pinned)) {
      promotionCandidates.push({ id: r.meta.id, kind: r.meta.kind, title: r.meta.title, action: 'promote_rules', reason: deg >= 2 ? `global preference with ${deg} links` : 'pinned global preference' });
    } else if ((r.meta.kind === 'lesson' || r.meta.kind === 'decision') && deg >= 3) {
      promotionCandidates.push({ id: r.meta.id, kind: r.meta.kind, title: r.meta.title, action: 'promote_rules', reason: `global ${r.meta.kind} with ${deg} links` });
    }
  }
  // 2) large projects whose project.md L1 overview is empty or stale (never overwrite pinned/human-approved or private cards)
  const staleOverviews: StaleOverview[] = [];
  for (const card of all.filter((r) => r.meta.kind === 'project' && r.meta.status === 'active' && !r.meta.private && !isExpired(r.meta, d0) && !isFixed(r))) {
    const pid = card.meta.projects?.[0] ?? card.meta.id.slice(4);
    const projRecs = live.filter((r) => !isExpired(r.meta, d0) && r.meta.scope === 'project' && r.meta.projects?.includes(pid));
    if (projRecs.length < OVERVIEW_KNOWLEDGE_TRIGGER) continue;
    const currentLines = card.body.trim() ? card.body.trim().split('\n').filter((l) => l.trim()).length : 0;
    const cardAt = Date.parse(card.meta.updated ?? card.meta.created) || 0;
    const newSinceUpdate = projRecs.filter((r) => (Date.parse(r.meta.created) || 0) > cardAt).length;
    if (currentLines === 0 || newSinceUpdate >= OVERVIEW_STALE_NEW) {
      staleOverviews.push({ project: pid, id: card.meta.id, activeKnowledge: projRecs.length, currentLines, newSinceUpdate });
    }
  }
  const recentJournals: RecentJournal[] = addedJournals.slice(0, 15).map((r) => ({
    id: r.meta.id,
    project: r.meta.projects?.[0] ?? '',
    title: r.meta.title,
    created: r.meta.created,
  }));

  return { ...due, items, longPreferences, expired, staleFacts, journalPileup, recentJournals, staleOverviews, promotionCandidates };
}

export async function markConsolidated(cfg: Pick<Config, 'vault' | 'cache' | 'timezone'>, reviewed?: ReadonlyMap<string, MemRecord>): Promise<string> {
  return withLock(cfg.cache, async () => {
    const spec = await readSpec(cfg, { strict: true });
    const at = isoNow(cfg.timezone);
    // Only retain exceptions to the timestamp: concurrent arrivals/edits, and IDs seen in its last second.
    const pending: string[] = [], boundary: string[] = [];
    for (const r of await scanAll(cfg)) {
      const { id, status, kind, created } = r.meta;
      if (status !== 'active' || kind === 'project' || r.meta.private) continue;
      const before = reviewed?.get(id);
      if (reviewed && (!before || !sameVersion(before, r))) pending.push(id);
      else if (Date.parse(created) === Date.parse(at)) boundary.push(id);
    }
    spec.consolidated_at = at;
    spec.consolidation_pending = pending.length ? pending : undefined;
    spec.consolidated_boundary = boundary.length ? boundary : undefined;
    await atomicWrite(specPath(cfg), JSON.stringify(spec, null, 2) + '\n');
    return at;
  });
}
