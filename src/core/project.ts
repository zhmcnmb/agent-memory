import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import type { MemRecord } from './model.js';
import { scanAll } from './vault.js';

export type ProjectSource = 'env' | 'card-path' | 'git-remote' | 'dir-name' | 'none';
export interface Resolved { projectId: string | null; source: ProjectSource; card?: MemRecord }

const norm = (p: string) => {
  const r = path.resolve(p).replaceAll('\\', '/').replace(/\/+$/, '');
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

function gitRemote(cwd: string): string | null {
  for (let d = path.resolve(cwd); ; d = path.dirname(d)) {
    const cfgFile = path.join(d, '.git', 'config');
    if (existsSync(cfgFile)) {
      const m = /\[remote "origin"\][^[]*?url\s*=\s*(\S+)/.exec(readFileSync(cfgFile, 'utf8'));
      return m ? normalizeRemote(m[1]) : null;
    }
    if (path.dirname(d) === d) return null;
  }
}

/** Order (architecture 6.1): AMEM_PROJECT → card paths → git remote → directory name / alias → none. */
export async function resolveProject(cfg: Config, cwd: string, env: Record<string, string | undefined> = process.env, all?: MemRecord[]): Promise<Resolved> {
  const cards = (all ?? (await scanAll(cfg))).filter((r) => r.meta.kind === 'project' && r.meta.status === 'active');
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

  for (let d = path.resolve(cwd); path.dirname(d) !== d; d = path.dirname(d)) {
    const name = path.basename(d).toLowerCase();
    const hit = cards.find((c) => id(c).toLowerCase() === name || ((c.meta.aliases as string[] | undefined) ?? []).some((a) => a.toLowerCase() === name));
    if (hit) return { projectId: id(hit), source: 'dir-name', card: hit };
  }
  return { projectId: null, source: 'none' };
}
