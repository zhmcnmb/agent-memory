import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeSegment } from './model.js';

export interface Config {
  vault: string;
  cache: string;
  host: string;
  agent: string;
  /** the file the values came from, or null */
  file: string | null;
}

type Env = Record<string, string | undefined>;

/** Package root, used for the `<install dir>/../.amem.json` fallback (readable from the Codex sandbox). */
const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export function configCandidates(env: Env = process.env): string[] {
  return [env.AMEM_CONFIG, path.join(os.homedir(), '.config', 'amem', 'config.json'), path.join(PKG_ROOT, '..', '.amem.json')].filter(
    (p): p is string => !!p,
  );
}

/** Order: explicit overrides → AMEM_* env → first config file found → defaults. */
export function loadConfig(overrides: Partial<Config> = {}, env: Env = process.env): Config {
  let fileVals: Partial<Config> = {};
  let file: string | null = null;
  for (const c of configCandidates(env)) {
    if (!existsSync(c)) continue;
    try {
      fileVals = JSON.parse(readFileSync(c, 'utf8').replace(/^\uFEFF/, ''));
    } catch (e) {
      throw new Error(`bad config ${c}: ${(e as Error).message}`);
    }
    file = c;
    for (const k of ['vault', 'cache'] as const) if (fileVals[k]) fileVals[k] = path.resolve(path.dirname(c), fileVals[k]!);
    break;
  }
  const vault = overrides.vault ?? env.AMEM_VAULT ?? fileVals.vault;
  if (!vault) throw new Error(`no vault configured: set AMEM_VAULT or create one of ${configCandidates(env).join(', ')}`);
  const host = overrides.host ?? env.AMEM_HOST ?? fileVals.host ?? os.hostname().toLowerCase();
  return {
    vault: path.resolve(vault),
    // per machine and never inside the synced vault
    cache: path.resolve(overrides.cache ?? env.AMEM_CACHE ?? fileVals.cache ?? path.join(os.homedir(), '.cache', 'amem')),
    host: assertSafeSegment(host, 'host'),
    agent: overrides.agent ?? env.AMEM_AGENT ?? 'unknown',
    file,
  };
}
