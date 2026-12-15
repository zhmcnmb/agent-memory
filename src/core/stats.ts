import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { withLock } from './lock.js';
import { today, type MemRecord } from './model.js';
import { atomicWrite, parseJson, scanAll } from './vault.js';

/**
 * Per-host daily activity counters (`<cache>/stats.json`, never in the synced vault).
 * Stores counts only — never record text or secrets. Fail-open on read/write errors, and never overwrites
 * a corrupted stats file.
 */
const KEEP_DAYS = 400;

export interface DayStats {
  created?: Record<string, number>;
  updated?: number;
  cleaned?: number;
  searches?: number;
  found?: number;
  recalled?: number;
}

interface StatsFile {
  version: 1;
  since: string;
  days: Record<string, DayStats>;
}

export interface StatsReport {
  windowDays: number;
  since: string | null;
  active: number;
  totalCreated: number;
  createdByAgent: Record<string, number>;
  updated: number;
  cleaned: number;
  searches: number;
  found: number;
  recalled: number;
  nonEmptyRate: number | null;
  days: (DayStats & { day: string; recorded: boolean; backfilled?: boolean })[];
}

const statsPath = (cacheDir: string) => path.join(cacheDir, 'stats.json');

async function readStatsFile(cacheDir: string): Promise<StatsFile | null> {
  const file = statsPath(cacheDir);
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return { version: 1, since: '', days: {} };
    return null;
  }
  try {
    const j = parseJson<Partial<StatsFile>>(raw);
    if (!j || typeof j !== 'object' || Array.isArray(j)) return null;
    const days = j.days && typeof j.days === 'object' && !Array.isArray(j.days) ? (j.days as Record<string, DayStats>) : {};
    return { version: 1, since: typeof j.since === 'string' ? j.since : '', days };
  } catch {
    return null; // corrupt file: never overwrite it
  }
}

function addDayStats(dst: DayStats, src: DayStats): void {
  if (src.created) {
    dst.created ??= {};
    for (const [agent, n] of Object.entries(src.created)) dst.created[agent] = (dst.created[agent] ?? 0) + n;
  }
  if (src.updated) dst.updated = (dst.updated ?? 0) + src.updated;
  if (src.cleaned) dst.cleaned = (dst.cleaned ?? 0) + src.cleaned;
  if (src.searches) dst.searches = (dst.searches ?? 0) + src.searches;
  if (src.found) dst.found = (dst.found ?? 0) + src.found;
  if (src.recalled) dst.recalled = (dst.recalled ?? 0) + src.recalled;
}

/** Fail-open increment for today's local day counters. */
export async function recordStat(cacheDir: string, delta: DayStats, tz?: string, nowMs = Date.now()): Promise<void> {
  const hasAny =
    (delta.created && Object.keys(delta.created).length > 0) ||
    delta.updated ||
    delta.cleaned ||
    delta.searches ||
    delta.found ||
    delta.recalled;
  if (!hasAny) return;
  await withLock(cacheDir, async () => {
    const s = await readStatsFile(cacheDir);
    if (!s) return;
    const day = today(tz, new Date(nowMs));
    if (!s.since) s.since = day;
    s.days[day] ??= {};
    addDayStats(s.days[day], delta);
    const cutoff = today(tz, new Date(nowMs - KEEP_DAYS * 86_400_000));
    for (const k of Object.keys(s.days)) if (k < cutoff) delete s.days[k];
    await atomicWrite(statsPath(cacheDir), JSON.stringify(s));
  }, { name: 'stats' }).catch(() => {});
}

/** Aggregate daily stats for the last `windowDays` (1..400), backfilling `created` from vault files before `since`. */
export async function getStats(
  cfg: Pick<Config, 'vault' | 'cache' | 'timezone'>,
  windowDays = 7,
  all?: MemRecord[],
  nowMs = Date.now(),
): Promise<StatsReport> {
  const n = Math.max(1, Math.min(Math.trunc(windowDays) || 7, KEEP_DAYS));
  const recs = all ?? (await scanAll(cfg));
  const s = (await readStatsFile(cfg.cache)) ?? { version: 1, since: '', days: {} };

  const backfilled: Record<string, Record<string, number>> = {};
  let active = 0;
  for (const r of recs) {
    if (r.meta.kind === 'project') continue;
    if (r.meta.status === 'active') active++;
    const d = r.meta.created.slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) continue;
    backfilled[d] ??= {};
    const ag = r.meta.source.agent || 'unknown';
    backfilled[d][ag] = (backfilled[d][ag] ?? 0) + 1;
  }

  const days: StatsReport['days'] = [];
  const createdByAgent: Record<string, number> = {};
  let totalCreated = 0, updated = 0, cleaned = 0, searches = 0, found = 0, recalled = 0;
  for (let i = n - 1; i >= 0; i--) {
    const day = today(cfg.timezone, new Date(nowMs - i * 86_400_000));
    const recorded = !!s.since && day >= s.since;
    const entry: StatsReport['days'][number] = { day, recorded };
    if (recorded) {
      if (s.days[day]) addDayStats(entry, s.days[day]);
    } else if (backfilled[day]) {
      entry.backfilled = true;
      entry.created = { ...backfilled[day] };
    }
    if (entry.created) {
      for (const [ag, c] of Object.entries(entry.created)) {
        createdByAgent[ag] = (createdByAgent[ag] ?? 0) + c;
        totalCreated += c;
      }
    }
    updated += entry.updated ?? 0;
    cleaned += entry.cleaned ?? 0;
    searches += entry.searches ?? 0;
    found += entry.found ?? 0;
    recalled += entry.recalled ?? 0;
    days.push(entry);
  }
  return {
    windowDays: n,
    since: s.since || null,
    active,
    totalCreated,
    createdByAgent,
    updated,
    cleaned,
    searches,
    found,
    recalled,
    nonEmptyRate: searches > 0 ? Math.round((found / searches) * 1000) / 10 : null,
    days,
  };
}

export function renderStats(rep: StatsReport): string {
  const agents = Object.entries(rep.createdByAgent)
    .sort((a, b) => b[1] - a[1])
    .map(([a, c]) => `${a}:${c}`)
    .join(', ');
  const nonEmpty = rep.nonEmptyRate === null ? 'no searches yet' : `${rep.nonEmptyRate}% (${rep.found}/${rep.searches}, ${rep.recalled} hits)`;
  const head = [
    `amem stats (${rep.windowDays}d | active ${rep.active}${rep.since ? ` | recorded since ${rep.since}` : ''})`,
    `  created : ${rep.totalCreated}${agents ? ` (${agents})` : ''}`,
    `  nonempty: ${nonEmpty}`,
    `  updated : ${rep.updated} | cleaned: ${rep.cleaned}`,
  ];
  const rows = rep.days
    .filter((d) => d.created || d.updated || d.cleaned || d.searches)
    .map((d) => {
      const c = d.created ? Object.values(d.created).reduce((a, b) => a + b, 0) : 0;
      return `  ${d.day}  +${c} created  ~${d.updated ?? 0} upd  -${d.cleaned ?? 0} clean  ${d.searches ? `search ${d.found ?? 0}/${d.searches}` : ''}${d.backfilled ? ' (backfilled)' : ''}`.trimEnd();
    });
  return [...head, ...rows].join('\n');
}
