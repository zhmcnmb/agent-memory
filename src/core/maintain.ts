import { spawnSync } from 'node:child_process';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import {
  archivableExpired,
  archivableJournals,
  isFixed,
  DEFAULT_EXPIRED_ARCHIVE_DAYS,
  DEFAULT_JOURNAL_ARCHIVE_DAYS,
  DEFAULT_KEEP_JOURNALS,
} from './consolidate.js';
import { withLock } from './lock.js';
import { isoNow, today, type MemRecord } from './model.js';
import { editReinforce, readReinforce } from './reinforce.js';
import { sameVersion } from './records.js';
import { recordStat } from './stats.js';
import { atomicWrite, parseJson, readRecord, resolveInVault, scanAll, serialize } from './vault.js';

export { DEFAULT_EXPIRED_ARCHIVE_DAYS, DEFAULT_JOURNAL_ARCHIVE_DAYS, DEFAULT_KEEP_JOURNALS };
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

function runGit(vault: string, args: string[], input?: string): { ok: boolean; stdout: string; stderr: string } {
  const r = spawnSync('git', args, { cwd: vault, input, encoding: 'utf8', windowsHide: true, timeout: 15_000 });
  return { ok: r.status === 0, stdout: (r.stdout ?? '').trimEnd(), stderr: (r.stderr ?? '').trim() };
}

/**
 * Create a local-only git commit snapshot of the vault before automated mutations.
 * Strictly fail-open: non-git vaults, missing identity, or clean trees return a skipped reason without throwing.
 */
export function gitSnapshotVault(vault: string, message: string, paths: Set<string>): GitSnapshotResult {
  if (!paths.size) return { committed: false, skippedReason: 'no record changes' };
  if (!existsSync(path.join(vault, '.git'))) return { committed: false, skippedReason: 'no .git directory' };
  const name = runGit(vault, ['config', '--get', 'user.name']);
  if (!name.ok || !name.stdout) return { committed: false, skippedReason: 'git user.name not configured' };
  const email = runGit(vault, ['config', '--get', 'user.email']);
  if (!email.ok || !email.stdout) return { committed: false, skippedReason: 'git user.email not configured' };
  const status = runGit(vault, ['status', '--porcelain=v1', '--no-renames', '-z', '-uall']);
  if (!status.ok) return { committed: false, skippedReason: status.stderr || 'git status failed' };
  // Never absorb an existing staged change, even when a user partially staged a target record.
  const dirty = status.stdout.split('\0').filter((s) => ['??', ' M', ' D'].includes(s.slice(0, 2)) && paths.has(s.slice(3)));
  if (!dirty.length) return { committed: false, skippedReason: 'clean or already staged' };
  const specs = ['--pathspec-from-file=-', '--pathspec-file-nul'];
  const names = (entries: string[]) => entries.map((s) => s.slice(3) + '\0').join('');
  const fresh = dirty.filter((s) => s.startsWith('??'));
  if (fresh.length) {
    const add = runGit(vault, ['--literal-pathspecs', 'add', '-N', ...specs], names(fresh));
    if (!add.ok) return { committed: false, skippedReason: add.stderr || 'git add failed' };
  }
  const commit = runGit(vault, ['--literal-pathspecs', 'commit', '--only', '-m', message, '--no-gpg-sign', ...specs], names(dirty));
  if (!commit.ok) {
    // Undo intent-to-add so failed commits never leave stale ` A` entries in the user's index.
    if (fresh.length) runGit(vault, ['--literal-pathspecs', 'rm', '--cached', '-q', ...specs], names(fresh));
    return { committed: false, skippedReason: commit.stderr || 'git commit failed' };
  }
  const head = runGit(vault, ['rev-parse', '--short', 'HEAD']);
  return { committed: true, ...(head.ok && head.stdout ? { hash: head.stdout } : {}) };
}

async function archiveDirect(cfg: Config, r: MemRecord): Promise<boolean> {
  const dest = `_archive/${r.path}`;
  const destAbs = resolveInVault(cfg.vault, dest);
  if (existsSync(destAbs)) return false;
  const fresh = await readRecord(cfg.vault, r.path);
  if (!sameVersion(r, fresh)) return false;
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
  opts: { dryRun?: boolean; gitSnapshot?: boolean; nowMs?: number; changedPaths?: Set<string> } = {},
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
    const expiredRecs = archivableExpired(all, d0, expiredArchiveDays);

    // 2) excess old active journals per project
    const journalRecs = archivableJournals(all, nowMs, keepJournals, journalArchiveDays);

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
      if (!old || old.meta.private || rep.meta.private || isFixed(old)) continue;
      if (old.meta.status === 'superseded' && !old.meta.superseded_by) {
        pointerRepairs.push({ rec: old, supersededBy: rep.meta.id });
      } else if (old.meta.status === 'active' && rep.meta.status === 'active') {
        pointerRepairs.push({ rec: old, supersededBy: rep.meta.id });
      }
    }

    // 4) cache GC preview: keep only live (active/proposed) records; superseded records already passed heat on via passOnReinforce
    const liveIdSet = new Set(
      all
        .filter((r) => (r.meta.status === 'active' || r.meta.status === 'proposed') && !archivedIds.has(r.meta.id))
        .map((r) => r.meta.id),
    );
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

    if (wantGit && willMutateVault) {
      const paths = new Set([...expiredRecs, ...journalRecs, ...pointerRepairs.map((p) => p.rec)].map((r) => r.path));
      snapshot = gitSnapshotVault(cfg.vault, 'amem: pre-maintain snapshot', paths);
    }

    let cleaned = 0;
    for (const r of expiredRecs) {
      if (await archiveDirect(cfg, r)) {
        archivedExpired.push({ id: r.meta.id, title: r.meta.title, valid_until: r.meta.valid_until! });
        opts.changedPaths?.add(r.path).add(`_archive/${r.path}`);
        cleaned++;
      }
    }
    for (const r of journalRecs) {
      if (await archiveDirect(cfg, r)) {
        archivedJournals.push({ id: r.meta.id, project: r.meta.projects?.[0] ?? '', title: r.meta.title, created: r.meta.created });
        opts.changedPaths?.add(r.path).add(`_archive/${r.path}`);
        cleaned++;
      }
    }
    for (const p of pointerRepairs) {
      const fresh = await readRecord(cfg.vault, p.rec.path);
      if (!sameVersion(p.rec, fresh)) continue;
      const meta = { ...fresh.meta, status: 'superseded' as const, superseded_by: p.supersededBy, updated: isoNow(cfg.timezone) };
      await atomicWrite(resolveInVault(cfg.vault, fresh.path), serialize(meta, fresh.body, fresh.doc));
      repairedPointers.push({ id: p.rec.meta.id, supersededBy: p.supersededBy });
      opts.changedPaths?.add(p.rec.path);
    }
    if (cleaned > 0) await recordStat(cfg.cache, { cleaned }, cfg.timezone);

    if (deadReinIds.length > 0) {
      await editReinforce(cfg.cache, (latest) => {
        for (const id of deadReinIds) delete latest[id];
        return true;
      });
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
