import { existsSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertSafeSegment } from './model.js';

export type Lang = 'zh' | 'en';
export const CONSOLIDATE_PROVIDERS = ['pi', 'agy', 'claude', 'openai', 'command'] as const;
export type ConsolidateProvider = (typeof CONSOLIDATE_PROVIDERS)[number];

export interface ConsolidateConfig {
  /** Spawn silent background consolidation from brief --hook when due (default: true when provider is set) */
  auto?: boolean;
  /** Custom model runner backend */
  provider?: ConsolidateProvider;
  /** Custom model identifier passed to provider CLI or OpenAI-compatible API */
  model?: string;
  /** Optional reasoning effort (for agy --effort) */
  effort?: string;
  /** OpenAI-compatible base URL (for provider="openai", e.g. https://api.openai.com/v1) */
  baseUrl?: string;
  /** Environment variable name holding API key for provider="openai" (never store raw secret in config) */
  apiKeyEnv?: string;
  /** Custom argv for provider="command" (prompt sent on stdin, JSON read from stdout; supports {model}) */
  command?: string[];
  /** Periodic consolidation interval in days when at least 1 record was added (default: 7) */
  intervalDays?: number;
  /** Model call timeout in seconds (default: 180) */
  timeoutSec?: number;
  /** Active journals to retain per project before cold-archiving older excess (default: 10) */
  keepJournals?: number;
  /** Age threshold in days for cold-archiving excess journals (default: 30) */
  journalArchiveDays?: number;
  /** Grace days after valid_until before cold-archiving expired records (default: 14) */
  expiredArchiveDays?: number;
  /** Auto-commit local vault git snapshot before maintain/auto-consolidate mutations (default: true) */
  gitSnapshot?: boolean;
}

export interface Config {
  vault: string;
  cache: string;
  host: string;
  agent: string;
  lang?: Lang;
  /** IANA zone for every timestamp the vault stores (`.amv.json` `timezone`); unset = this process's zone */
  timezone?: string;
  /** Optional silent maintenance & custom-model auto-consolidation settings */
  consolidate?: ConsolidateConfig;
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

function parseBoolEnv(v?: string): boolean | undefined {
  if (v === undefined || v === '') return undefined;
  const s = v.trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(s)) return true;
  if (['0', 'false', 'no', 'off'].includes(s)) return false;
  return undefined;
}

function mergeConsolidate(fileVal: ConsolidateConfig | undefined, overrideVal: ConsolidateConfig | undefined, env: Env): ConsolidateConfig | undefined {
  const raw: ConsolidateConfig = { ...(fileVal ?? {}), ...(overrideVal ?? {}) };
  if (env.AMEM_CONSOLIDATE_PROVIDER) raw.provider = env.AMEM_CONSOLIDATE_PROVIDER.trim() as ConsolidateProvider;
  if (env.AMEM_CONSOLIDATE_MODEL) raw.model = env.AMEM_CONSOLIDATE_MODEL.trim();
  if (env.AMEM_CONSOLIDATE_EFFORT) raw.effort = env.AMEM_CONSOLIDATE_EFFORT.trim();
  if (env.AMEM_CONSOLIDATE_BASE_URL) raw.baseUrl = env.AMEM_CONSOLIDATE_BASE_URL.trim();
  if (env.AMEM_CONSOLIDATE_API_KEY_ENV) raw.apiKeyEnv = env.AMEM_CONSOLIDATE_API_KEY_ENV.trim();
  const envAuto = parseBoolEnv(env.AMEM_CONSOLIDATE_AUTO);
  if (envAuto !== undefined) raw.auto = envAuto;
  if (raw.provider !== undefined && !CONSOLIDATE_PROVIDERS.includes(raw.provider)) {
    throw new Error(`bad consolidate.provider ${JSON.stringify(raw.provider)}: use one of ${CONSOLIDATE_PROVIDERS.join(', ')}`);
  }
  return Object.keys(raw).length ? raw : undefined;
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
  const consolidate = mergeConsolidate(fileVals.consolidate, overrides.consolidate, env);
  return {
    vault,
    timezone: vaultTimezone(vault),
    // per machine and never inside the synced vault
    cache: path.resolve(expandHome(rawCache)),
    host: assertSafeSegment(host, 'host'),
    agent: overrides.agent ?? env.AMEM_AGENT ?? 'unknown',
    lang: parseLang(overrides.lang ?? env.AMEM_LANG ?? fileVals.lang),
    ...(consolidate && { consolidate }),
    file,
  };
}
