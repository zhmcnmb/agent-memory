import { spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { isFixed } from './consolidate.js';
import { byNewest } from './journal.js';
import { withLock } from './lock.js';
import { isoNow, today, type MemRecord } from './model.js';
import { readReinforce } from './reinforce.js';
import { recordStat } from './stats.js';
import { atomicWrite, parseJson, readRecord, resolveInVault, scanAll, serialize } from './vault.js';

export const DEFAULT_KEEP_JOURNALS = 10;
export const DEFAULT_JOURNAL_ARCHIVE_DAYS = 30;
export const DEFAULT_EXPIRED_ARCHIVE_DAYS = 14;
const SESSION_TTL_MS = 24 * 3_600_000;

export interface GitSnapshotResult {
  committed: boolean;
  hash?: string;
  skippedReason?: string;
}

export interface MaintainResult {
  dryRun: boolean;
  snapshot: GitSnapshotResult;
  archivedExpired: { id: string; title: string; valid_until: string }[];
  archivedJournals: { id: string; project: string; title: string; created: string }[];
  repairedPointers: { id: string; supersededBy: string }[];
  prunedReinforce: number;
  prunedSessions: number;
}

function runGit(vault: string, args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync('git', args, { cwd: vault, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return { ok: r.status === 0, stdout: (r.stdout ?? '').trim(), stderr: (r.stderr ?? '').trim() };
}

/**
 * Create a local-only git commit snapshot of the vault before automated mutations.
 * Strictly fail-open: non-git vaults, missing identity, or clean trees return a skipped reason without throwing.
 */
export function gitSnapshotVault(vault: string, message: string): GitSnapshotResult {
  if (!existsSync(path.join(vault, '.git'))) return { committed: false, skippedReason: 'no .git directory' };
  const name = runGit(vault, ['config', '--get', 'user.name']);
  if (!name.ok || !name.stdout) return { committed: false, skippedReason: 'git user.name not configured' };
  const status = runGit(vault, ['status', '--porcelain']);
  if (!status.ok) return { committed: false, skippedReason: status.stderr || 'git status failed' };
  if (!status.stdout) return { committed: false, skippedReason: 'clean' };
  const add = runGit(vault, ['add', '-A']);
  if (!add.ok) return { committed: false, skippedReason: add.stderr || 'git add failed' };
  const commit = runGit(vault, ['commit', '-m', message, '--no-gpg-sign']);
  if (!commit.ok) return { committed: false, skippedReason: commit.stderr || 'git commit failed' };
  const head = runGit(vault, ['rev-parse', '--short', 'HEAD']);
  return { committed: true, ...(head.ok && head.stdout ? { hash: head.stdout } : {}) };
}

function daysBetween(olderYmd: string, newerYmd: string): number {
  const a = Date.parse(`${olderYmd.slice(0, 10)}T00:00:00Z`);
  const b = Date.parse(`${newerYmd.slice(0, 10)}T00:00:00Z`);
  if (Number.isNaN(a) || Number.isNaN(b)) return 0;
  return Math.floor((b - a) / 86_400_000);
}

async function archiveDirect(cfg: Config, r: MemRecord): Promise<boolean> {
  const dest = `_archive/${r.path}`;
  const destAbs = resolveInVault(cfg.vault, dest);
  if (existsSync(destAbs)) return false;
  const fresh = await readRecord(cfg.vault, r.path);
  if (fresh.meta.status === 'archived') return false;
  const meta = { ...fresh.meta, status: 'archived' as const, updated: isoNow(cfg.timezone) };
  await atomicWrite(destAbs, serialize(meta, fresh.body, fresh.doc), { exclusive: true });
  await fs.rm(resolveInVault(cfg.vault, fresh.path));
  return true;
}

/**
 * Deterministic, zero-LLM silent vault maintenance:
 * 1. Cold-archive records past `valid_until + expiredArchiveDays` (skipping fixed/private/project).
 * 2. Cold-archive excess project journals beyond the newest `keepJournals` and older than `journalArchiveDays`.
 * 3. Repair unambiguous one-way missing `superseded_by` back-pointers.
 * 4. Prune dead/archived record ids from local `reinforce.json` and expired `sessions.json` entries.
 * Takes a local git snapshot before mutating vault files when `.git` is present and `gitSnapshot !== false`.
 */
export async function maintain(
  cfg: Config,
  opts: { dryRun?: boolean; gitSnapshot?: boolean; nowMs?: number } = {},
): Promise<MaintainResult> {
  const dryRun = opts.dryRun === true;
  const nowMs = opts.nowMs ?? Date.now();
  const c = cfg.consolidate ?? {};
  const keepJournals = c.keepJournals ?? DEFAULT_KEEP_JOURNALS;
  const journalArchiveDays = c.journalArchiveDays ?? DEFAULT_JOURNAL_ARCHIVE_DAYS;
  const expiredArchiveDays = c.expiredArchiveDays ?? DEFAULT_EXPIRED_ARCHIVE_DAYS;
  const wantGit = opts.gitSnapshot ?? c.gitSnapshot ?? true;

  return withLock(cfg.cache, async () => {
    const all = await scanAll(cfg);
    const d0 = today(cfg.timezone, new Date(nowMs));
    const byId = new Map(all.map((r) => [r.meta.id, r]));

    // 1) expired records beyond grace period
    const expiredRecs = all.filter(
      (r) =>
        r.meta.status === 'active' &&
        r.meta.kind !== 'project' &&
        !r.meta.private &&
        !isFixed(r) &&
        !!r.meta.valid_until &&
        daysBetween(r.meta.valid_until, d0) > expiredArchiveDays,
    );

    // 2) excess old active journals per project
    const journalsByProj = new Map<string, MemRecord[]>();
    for (const r of all) {
      if (r.meta.kind !== 'journal' || r.meta.status !== 'active' || r.meta.private || isFixed(r)) continue;
      const p = r.meta.projects?.[0] ?? '';
      if (!p) continue;
      const list = journalsByProj.get(p) ?? [];
      list.push(r);
      journalsByProj.set(p, list);
    }
    const journalCut = nowMs - journalArchiveDays * 86_400_000;
    const journalRecs: MemRecord[] = [];
    for (const list of journalsByProj.values()) {
      list.sort(byNewest);
      for (const r of list.slice(keepJournals)) {
        const createdMs = Date.parse(r.meta.created);
        if (!Number.isNaN(createdMs) && createdMs < journalCut) journalRecs.push(r);
      }
    }

    // 3) unambiguous missing superseded_by back-pointers
    const claimers = new Map<string, MemRecord[]>();
    for (const r of all) {
      for (const oldId of r.meta.supersedes ?? []) {
        const list = claimers.get(oldId) ?? [];
        list.push(r);
        claimers.set(oldId, list);
      }
    }
    const archivedIds = new Set([...expiredRecs, ...journalRecs].map((r) => r.meta.id));
    const pointerRepairs: { rec: MemRecord; supersededBy: string }[] = [];
    for (const [oldId, reps] of claimers) {
      if (reps.length !== 1 || archivedIds.has(oldId)) continue;
      const old = byId.get(oldId);
      const rep = reps[0];
      if (!old) continue;
      if (old.meta.status === 'superseded' && !old.meta.superseded_by) {
        pointerRepairs.push({ rec: old, supersededBy: rep.meta.id });
      } else if (old.meta.status === 'active' && rep.meta.status === 'active') {
        pointerRepairs.push({ rec: old, supersededBy: rep.meta.id });
      }
    }

    // 4) cache GC preview
    const liveIdSet = new Set(all.map((r) => r.meta.id).filter((id) => !archivedIds.has(id)));
    const rein = await readReinforce(cfg.cache);
    const deadReinIds = Object.keys(rein).filter((id) => !liveIdSet.has(id));
    let prunedSessions = 0;
    const sessPath = path.join(cfg.cache, 'sessions.json');
    let sessNext: Record<string, { projectId: string; at: number }> | null = null;
    try {
      const raw = parseJson<Record<string, { projectId: string; at: number }>>(await fs.readFile(sessPath, 'utf8'));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
        const kept: Record<string, { projectId: string; at: number }> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (v && typeof v.projectId === 'string' && nowMs - v.at <= SESSION_TTL_MS) kept[k] = v;
          else prunedSessions++;
        }
        if (prunedSessions > 0) sessNext = kept;
      }
    } catch {
      // fail-open
    }

    const willMutateVault = expiredRecs.length > 0 || journalRecs.length > 0 || pointerRepairs.length > 0;
    let snapshot: GitSnapshotResult = { committed: false, skippedReason: dryRun ? 'dry-run' : wantGit ? 'no vault mutations' : 'disabled' };
    const archivedExpired: MaintainResult['archivedExpired'] = [];
    const archivedJournals: MaintainResult['archivedJournals'] = [];
    const repairedPointers: MaintainResult['repairedPointers'] = [];

    if (dryRun) {
      for (const r of expiredRecs) archivedExpired.push({ id: r.meta.id, title: r.meta.title, valid_until: r.meta.valid_until! });
      for (const r of journalRecs) archivedJournals.push({ id: r.meta.id, project: r.meta.projects?.[0] ?? '', title: r.meta.title, created: r.meta.created });
      for (const p of pointerRepairs) repairedPointers.push({ id: p.rec.meta.id, supersededBy: p.supersededBy });
      return { dryRun: true, snapshot, archivedExpired, archivedJournals, repairedPointers, prunedReinforce: deadReinIds.length, prunedSessions };
    }

    if (wantGit && willMutateVault) snapshot = gitSnapshotVault(cfg.vault, 'amem: pre-maintain snapshot');

    let cleaned = 0;
    for (const r of expiredRecs) {
      if (await archiveDirect(cfg, r)) {
        archivedExpired.push({ id: r.meta.id, title: r.meta.title, valid_until: r.meta.valid_until! });
        cleaned++;
      }
    }
    for (const r of journalRecs) {
      if (await archiveDirect(cfg, r)) {
        archivedJournals.push({ id: r.meta.id, project: r.meta.projects?.[0] ?? '', title: r.meta.title, created: r.meta.created });
        cleaned++;
      }
    }
    for (const p of pointerRepairs) {
      const fresh = await readRecord(cfg.vault, p.rec.path);
      const meta = { ...fresh.meta, status: 'superseded' as const, superseded_by: p.supersededBy, updated: isoNow(cfg.timezone) };
      await atomicWrite(resolveInVault(cfg.vault, fresh.path), serialize(meta, fresh.body, fresh.doc));
      repairedPointers.push({ id: p.rec.meta.id, supersededBy: p.supersededBy });
    }
    if (cleaned > 0) await recordStat(cfg.cache, { cleaned }, cfg.timezone);

    if (deadReinIds.length > 0) {
      for (const id of deadReinIds) delete rein[id];
      await atomicWrite(path.join(cfg.cache, 'reinforce.json'), JSON.stringify(rein));
    }
    if (sessNext) {
      await atomicWrite(sessPath, JSON.stringify(sessNext));
    }

    return {
      dryRun: false,
      snapshot,
      archivedExpired,
      archivedJournals,
      repairedPointers,
      prunedReinforce: deadReinIds.length,
      prunedSessions,
    };
  });
}
