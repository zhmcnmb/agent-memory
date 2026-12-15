import { promises as fs } from 'node:fs';
import path from 'node:path';
import { withLock } from './lock.js';
import { today } from './model.js';
import { atomicWrite, parseJson } from './vault.js';

/**
 * Per-host reinforcement store (`<cache>/reinforce.json`, never in the synced vault).
 * Modeled after Magpie's half-life reinforcement:
 * - Each distinct local calendar day a record is recalled or confirmed counts once (up to MAX_DAYS = 60),
 *   so repeated reads in a single debugging loop cannot pin an old note forever.
 * - Strength decays exponentially with a 30-day half-life, so a brand-new preference is not buried under
 *   a record popular six months ago.
 * - Superseding/merging passes old members' reinforcement days and uses onto the replacement (`passOnReinforce`).
 * - Strictly fail-open: sandboxed hooks or unreadable cache files never fail a read or write.
 */
export const REINFORCE_MAX_DAYS = 60;
export const REINFORCE_HALF_LIFE_DAYS = 30;
const USE_THROTTLE_MS = 60_000;

export interface ReinforceEntry {
  /** unique local calendar days YYYY-MM-DD, sorted ascending, capped at REINFORCE_MAX_DAYS */
  days: string[];
  /** epoch ms when last recalled/confirmed */
  lastAt: number;
  /** throttled recall count (at most +1 per record per minute) */
  uses: number;
  /** inherited count from merged predecessors beyond the 60-day window */
  prior?: number;
  priorAt?: number;
}

export type ReinforceMap = Record<string, ReinforceEntry>;

const reinforcePath = (cacheDir: string) => path.join(cacheDir, 'reinforce.json');

export async function readReinforce(cacheDir: string): Promise<ReinforceMap> {
  try {
    const j = parseJson(await fs.readFile(reinforcePath(cacheDir), 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as ReinforceMap;
  } catch {
    // fail-open
  }
  return {};
}

// Vault writes also update this cache, so use a distinct lock shared with readers and maintenance GC.
export async function editReinforce(cacheDir: string, edit: (cur: ReinforceMap) => boolean): Promise<void> {
  await withLock(cacheDir, async () => {
    const cur = await readReinforce(cacheDir);
    if (edit(cur)) await atomicWrite(reinforcePath(cacheDir), JSON.stringify(cur));
  }, { name: 'reinforce' }).catch(() => {});
}

function addDays(existing: string[], more: string[]): string[] {
  const set = new Set(existing.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)));
  for (const d of more) if (/^\d{4}-\d{2}-\d{2}$/.test(d)) set.add(d);
  const sorted = [...set].sort();
  return sorted.length > REINFORCE_MAX_DAYS ? sorted.slice(-REINFORCE_MAX_DAYS) : sorted;
}

/**
 * Record recall/confirmation for one or more record ids.
 * Throttled to at most once per minute per id so a search followed by amem_get does not double-count.
 */
export async function reinforceIds(
  cacheDir: string,
  ids: string[],
  tz?: string,
  { nowMs = Date.now(), countUse = true }: { nowMs?: number; countUse?: boolean } = {},
): Promise<void> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return;
  await editReinforce(cacheDir, (cur) => {
    const day = today(tz, new Date(nowMs));
    let dirty = false;
    for (const id of uniq) {
      const prev = cur[id];
      if (prev && nowMs - prev.lastAt < USE_THROTTLE_MS) continue;
      cur[id] = {
        days: addDays(prev?.days ?? [], [day]),
        lastAt: nowMs,
        uses: (prev?.uses ?? 0) + (countUse ? 1 : 0),
        ...(prev?.prior ? { prior: prev.prior, priorAt: prev.priorAt } : {}),
      };
      dirty = true;
    }
    return dirty;
  });
}

/**
 * Carry predecessors' reinforcement days and uses onto a replacement record created by supersede/merge.
 * Also confirms the replacement on today's day.
 */
export async function passOnReinforce(
  cacheDir: string,
  intoId: string,
  fromIds: string[],
  tz?: string,
  nowMs = Date.now(),
): Promise<void> {
  if (!intoId || !fromIds.length) return;
  await editReinforce(cacheDir, (cur) => {
    const day = today(tz, new Date(nowMs));
    const base = cur[intoId];
    let days = addDays(base?.days ?? [], [day]);
    let uses = base?.uses ?? 0;
    let lastAt = Math.max(base?.lastAt ?? 0, nowMs);
    let prior = base?.prior ?? 0;
    let priorAt = base?.priorAt ?? 0;
    for (const id of fromIds) {
      const f = cur[id];
      if (!f) continue;
      days = addDays(days, f.days);
      uses += f.uses ?? 0;
      if (f.lastAt > lastAt) lastAt = f.lastAt;
      if (f.prior) {
        prior = Math.min(prior + f.prior, REINFORCE_MAX_DAYS);
        priorAt = Math.max(priorAt, f.priorAt ?? f.lastAt);
      }
    }
    cur[intoId] = {
      days,
      lastAt,
      uses,
      ...(prior > 0 ? { prior, priorAt } : {}),
    };
    return true;
  });
}

function decayWeight(atMs: number, nowMs: number): number {
  const ageDays = Math.max(0, (nowMs - atMs) / 86_400_000);
  return Math.pow(2, -ageDays / REINFORCE_HALF_LIFE_DAYS);
}

/**
 * Half-life strength of a record at `nowMs`:
 * - Each distinct day reinforced counts `2^(-ageDays / 30)`.
 * - The record's own `updated ?? created` day counts once if not already in `days`, so a freshly written
 *   record starts at 1.0 and decays cleanly over time without being buried by ancient high-use records.
 */
export function strengthOf(entry: ReinforceEntry | undefined, updatedOrCreatedIso: string, nowMs = Date.now()): number {
  let score = 0;
  let sawChanged = false;
  const changedDay = updatedOrCreatedIso.slice(0, 10);
  if (entry) {
    for (const d of entry.days) {
      const ms = Date.parse(`${d}T12:00:00Z`);
      if (!Number.isNaN(ms)) score += decayWeight(ms, nowMs);
      if (d === changedDay) sawChanged = true;
    }
    if (entry.prior && entry.prior > 0) {
      score += entry.prior * decayWeight(entry.priorAt ?? entry.lastAt, nowMs);
    }
  }
  if (!sawChanged) {
    const ms = Date.parse(updatedOrCreatedIso);
    if (!Number.isNaN(ms)) score += decayWeight(ms, nowMs);
  }
  return score;
}
