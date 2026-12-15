import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeSegment } from './model.js';

export type Lang = 'zh' | 'en';

export interface Config {
  vault: string;
  cache: string;
  host: string;
  agent: string;
  lang?: Lang;
  /** IANA zone for every timestamp the vault stores (`.amv.json` `timezone`); unset = this process's zone */
  timezone?: string;
  /** the file the values came from, or null */
  file: string | null;
}

/** Expand leading `~` / `~/` / `~\` to the user's home directory. */
export function expandHome(p: string, home = os.homedir()): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

function parseLang(v?: string): Lang {
  return v?.toLowerCase().startsWith('en') ? 'en' : 'zh';
}

/** The vault-wide zone: one vault, one calendar, whatever zone each host runs in. Bad files are left to lint/doctor. */
function vaultTimezone(vault: string): string | undefined {
  let tz: unknown;
  try {
    tz = JSON.parse(readFileSync(path.join(vault, '.amv.json'), 'utf8').replace(/^\uFEFF/, '')).timezone;
  } catch {
    return undefined;
  }
  if (tz === undefined) return undefined;
  try {
    if (typeof tz !== 'string') throw new Error();
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    throw new Error(`bad .amv.json timezone ${JSON.stringify(tz)}: use an IANA name such as Asia/Taipei`);
  }
  return tz;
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
    for (const k of ['vault', 'cache'] as const) if (fileVals[k]) fileVals[k] = path.resolve(path.dirname(c), expandHome(fileVals[k]!));
    break;
  }
  const rawVault = overrides.vault ?? env.AMEM_VAULT ?? fileVals.vault;
  if (!rawVault) throw new Error(`no vault configured: set AMEM_VAULT or create one of ${configCandidates(env).join(', ')}`);
  const vault = path.resolve(expandHome(rawVault));
  const host = overrides.host ?? env.AMEM_HOST ?? fileVals.host ?? os.hostname().toLowerCase();
  const rawCache = overrides.cache ?? env.AMEM_CACHE ?? fileVals.cache ?? path.join(os.homedir(), '.cache', 'amem');
  return {
    vault,
    timezone: vaultTimezone(vault),
    // per machine and never inside the synced vault
    cache: path.resolve(expandHome(rawCache)),
    host: assertSafeSegment(host, 'host'),
    agent: overrides.agent ?? env.AMEM_AGENT ?? 'unknown',
    lang: parseLang(overrides.lang ?? env.AMEM_LANG ?? fileVals.lang),
    file,
  };
}
