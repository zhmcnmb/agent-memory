import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { MemRecord } from './model.js';
import { scanAll } from './vault.js';

export type ProjectSource = 'env' | 'card-path' | 'git-remote' | 'dir-name' | 'session' | 'none';
export interface Resolved { projectId: string | null; source: ProjectSource; card?: MemRecord }

// symlinked roots (/home/u/data -> /data) must match either spelling; paths of other hosts do not exist here and stay as written
export const real = (p: string) => {
  try {
    return realpathSync.native(p);
  } catch {
    return path.resolve(p);
  }
};
const norm = (p: string) => {
  const r = real(p).replaceAll('\\', '/').replace(/\/+$/, '');
  return process.platform === 'win32' || /^[A-Za-z]:/.test(r) ? r.toLowerCase() : r;
};

/** github.com/owner/repo for https, ssh and scp-style remotes. */
export function normalizeRemote(url: string): string {
  return url
    .trim()
    .replace(/^[a-z+]+:\/\//i, '')
    .replace(/^[^@/]+@/, '')
    .replace(/^([^/:]+):(?!\d+\/)/, '$1/')
    .replace(/:\d+\//, '/')
    .replace(/\.git$/, '')
    .replace(/\/+$/, '')
    .toLowerCase();
}

function readOrigin(cfgFile: string): string | null {
  if (!existsSync(cfgFile)) return null;
  const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(readFileSync(cfgFile, 'utf8'));
  return m ? normalizeRemote(m[1]) : null;
}

/** Resolve `.git` directory or `gitdir:` file (worktrees / submodules) to the origin remote URL. */
function gitRemoteAt(dir: string): string | null {
  const dotGit = path.join(dir, '.git');
  let st;
  try {
    st = statSync(dotGit);
  } catch {
    return null;
  }
  if (st.isDirectory()) return readOrigin(path.join(dotGit, 'config'));
  if (!st.isFile()) return null;
  const m = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
  if (!m) return null;
  const gitDir = path.resolve(dir, m[1].trim());
  const direct = readOrigin(path.join(gitDir, 'config'));
  if (direct) return direct;
  // git worktrees keep their shared config under `<gitdir>/<commondir>/config`
  const commonPath = path.join(gitDir, 'commondir');
  if (existsSync(commonPath)) {
    const commonDir = path.resolve(gitDir, readFileSync(commonPath, 'utf8').trim());
    return readOrigin(path.join(commonDir, 'config'));
  }
  return null;
}

function gitRemote(cwd: string): string | null {
  const starts = [...new Set([path.resolve(cwd), real(cwd)])];
  for (const start of starts) {
    for (let d = start; ; d = path.dirname(d)) {
      const r = gitRemoteAt(d);
      if (r) return r;
      if (path.dirname(d) === d) break;
    }
  }
  return null;
}

const looseKey = (s: string) => s.toLowerCase().replace(/[-_\s]+/g, '');

/**
 * Resolve a user/agent-supplied project string to its canonical active card ID when unambiguous
 * (exact match, case-insensitive ID, exact alias, or separator-insensitive ID).
 */
export function resolveCanonicalProject(input: string, all: MemRecord[]): { id: string; card?: MemRecord; canonicalizedFrom?: string } {
  const cards = all.filter((r) => r.meta.kind === 'project' && r.meta.status === 'active' && !r.meta.private);
  const idOf = (c: MemRecord) => c.meta.projects?.[0] ?? c.meta.id.slice(4);
  const trimmed = input.trim();
  const exact = cards.find((c) => idOf(c) === trimmed);
  if (exact) return { id: idOf(exact), card: exact };
  const lower = trimmed.toLowerCase();
  const byCase = cards.filter((c) => idOf(c).toLowerCase() === lower);
  if (byCase.length === 1) return { id: idOf(byCase[0]), card: byCase[0], canonicalizedFrom: trimmed };
  const byAlias = cards.filter((c) => ((c.meta.aliases as string[] | undefined) ?? []).some((a) => a.trim().toLowerCase() === lower));
  if (byAlias.length === 1) return { id: idOf(byAlias[0]), card: byAlias[0], canonicalizedFrom: trimmed };
  const lk = looseKey(trimmed);
  if (lk.length >= 2) {
    const byLoose = cards.filter((c) => looseKey(idOf(c)) === lk);
    if (byLoose.length === 1) return { id: idOf(byLoose[0]), card: byLoose[0], canonicalizedFrom: trimmed };
  }
  return { id: trimmed };
}

/** Order (architecture 6.1): AMEM_PROJECT → card paths → git remote → directory name / alias → none. */
export async function resolveProject(cfg: Config, cwd: string, env: Record<string, string | undefined> = process.env, all?: MemRecord[]): Promise<Resolved> {
  const cards = (all ?? (await scanAll(cfg))).filter((r) => r.meta.kind === 'project' && r.meta.status === 'active' && !r.meta.private);
  const id = (c: MemRecord) => c.meta.projects?.[0] ?? c.meta.id.slice(4);
  if (env.AMEM_PROJECT) return { projectId: env.AMEM_PROJECT, source: 'env', card: cards.find((c) => id(c) === env.AMEM_PROJECT) };

  const here = norm(cwd);
  let best: { card: MemRecord; len: number } | undefined;
  for (const c of cards) {
    // one host may list several roots (e.g. a data dir and a module dir inside another repo)
    for (const p of ([] as string[]).concat((c.meta.paths as Record<string, string | string[]> | undefined)?.[cfg.host] ?? [])) {
      const root = norm(p);
      if ((here === root || here.startsWith(root + '/')) && root.length > (best?.len ?? -1)) best = { card: c, len: root.length };
    }
  }
  if (best) return { projectId: id(best.card), source: 'card-path', card: best.card };

  const remote = gitRemote(cwd);
  const byRemote = remote && cards.find((c) => typeof c.meta.git_remote === 'string' && normalizeRemote(c.meta.git_remote) === remote);
  if (byRemote) return { projectId: id(byRemote), source: 'git-remote', card: byRemote };

  for (const start of [...new Set([path.resolve(cwd), real(cwd)])]) {
    for (let d = start; path.dirname(d) !== d; d = path.dirname(d)) {
      const name = path.basename(d).toLowerCase();
      const hit = cards.find((c) => id(c).toLowerCase() === name || ((c.meta.aliases as string[] | undefined) ?? []).some((a) => a.toLowerCase() === name));
      if (hit) return { projectId: id(hit), source: 'dir-name', card: hit };
    }
  }
  return { projectId: null, source: 'none' };
}
