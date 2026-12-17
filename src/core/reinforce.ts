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
 * - Superseding/merging passes old members' reinforcement days onto the replacement (`passOnReinforce`).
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
 * Throttled to one cache write per id per minute; days already dedupe repeated reads.
 */
export async function reinforceIds(
  cacheDir: string,
  ids: string[],
  tz?: string,
  { nowMs = Date.now() }: { nowMs?: number } = {},
): Promise<void> {
  const uniq = [...new Set(ids.filter(Boolean))];
  if (!uniq.length) return;
  await editReinforce(cacheDir, (cur) => {
    const day = today(tz, new Date(nowMs));
    let dirty = false;
    for (const id of uniq) {
      const prev = cur[id];
      if (prev && nowMs - prev.lastAt < USE_THROTTLE_MS) continue;
      cur[id] = { days: addDays(prev?.days ?? [], [day]), lastAt: nowMs };
      dirty = true;
    }
    return dirty;
  });
}

/**
 * Carry predecessors' reinforcement days onto a replacement record created by supersede/merge.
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
    let lastAt = Math.max(base?.lastAt ?? 0, nowMs);
    for (const id of fromIds) {
      const f = cur[id];
      if (!f) continue;
      days = addDays(days, f.days);
      if (f.lastAt > lastAt) lastAt = f.lastAt;
    }
    cur[intoId] = { days, lastAt };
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
 *   record starts at 1.0 and decays cleanly over time without being buried by records read often long ago.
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
  }
  if (!sawChanged) {
    const ms = Date.parse(updatedOrCreatedIso);
    if (!Number.isNaN(ms)) score += decayWeight(ms, nowMs);
  }
  return score;
}
