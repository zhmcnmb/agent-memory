import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { isAutoConsolidateEnabled, readAutoConsolidateState } from './auto_consolidate.js';
import { configCandidates, loadConfig, type Config } from './config.js';
import { lint } from './lint.js';
import { resolveProject } from './project.js';
import { getStats } from './stats.js';
import { parseJson } from './vault.js';

export interface Check {
  name: string;
  status: 'ok' | 'warn' | 'error';
  detail: string;
}

export interface DoctorReport {
  ok: boolean;
  checks: Check[];
  config?: { file: string | null; vault: string; cache: string; host: string; lang: string };
}

/** Read-only environment and vault health check for onboarding and troubleshooting. */
export async function doctor(
  overrides: Partial<Config> = {},
  { cwd = process.cwd(), env = process.env as Record<string, string | undefined> } = {},
): Promise<DoctorReport> {
  const checks: Check[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({
    name: 'node',
    status: major >= 22 ? 'ok' : 'error',
    detail: major >= 22 ? `v${process.versions.node}` : `v${process.versions.node} (requires >=22)`,
  });

  let cfg: Config;
  try {
    cfg = loadConfig(overrides, env);
    checks.push({
      name: 'config',
      status: 'ok',
      detail: `${cfg.file ?? 'env/flags'} (host=${cfg.host}, lang=${cfg.lang ?? 'zh'})`,
    });
  } catch (e) {
    checks.push({
      name: 'config',
      status: 'error',
      detail: `${(e as Error).message}; candidates: ${configCandidates(env).join(', ')}`,
    });
    return { ok: false, checks };
  }

  let vaultOk = false;
  try {
    const st = await fs.stat(cfg.vault);
    if (!st.isDirectory()) throw new Error('not a directory');
    await fs.access(cfg.vault, fsConstants.R_OK | fsConstants.W_OK);
    const amvPath = path.join(cfg.vault, '.amv.json');
    let amvNote = 'no .amv.json';
    try {
      const amv = parseJson<{ amv?: unknown }>(await fs.readFile(amvPath, 'utf8'));
      if (!amv || typeof amv !== 'object' || Array.isArray(amv)) throw new Error('not a JSON object');
      amvNote = `amv=${amv.amv ?? '?'}`;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error(`.amv.json invalid: ${(e as Error).message}`);
    }
    vaultOk = true;
    checks.push({ name: 'vault', status: 'ok', detail: `${cfg.vault} (${amvNote}, readable/writable)` });
  } catch (e) {
    checks.push({ name: 'vault', status: 'error', detail: `${cfg.vault}: ${(e as Error).message}` });
  }

  try {
    await fs.mkdir(cfg.cache, { recursive: true });
    await fs.access(cfg.cache, fsConstants.R_OK | fsConstants.W_OK);
    checks.push({ name: 'cache', status: 'ok', detail: `${cfg.cache} (writable)` });
  } catch (e) {
    checks.push({ name: 'cache', status: 'error', detail: `${cfg.cache}: ${(e as Error).message}` });
  }

  if (vaultOk) {
    const proj = await resolveProject(cfg, cwd, env);
    checks.push({
      name: 'project',
      status: 'ok',
      detail: proj.projectId ? `${proj.projectId} via ${proj.source}` : '(none) via none',
    });

    const issues = await lint(cfg);
    const errs = issues.filter((i) => i.level === 'error').length;
    const warns = issues.filter((i) => i.level === 'warn').length;
    const infos = issues.filter((i) => i.level === 'info').length;
    checks.push({
      name: 'lint',
      status: errs > 0 ? 'error' : warns > 0 ? 'warn' : 'ok',
      detail: `${errs} errors, ${warns} warnings, ${infos} notes`,
    });

    const st = await getStats(cfg, 7);
    const byAgent = Object.entries(st.createdByAgent).sort((a, b) => b[1] - a[1]).map(([a, c]) => `${a}:${c}`).join(', ');
    const nonEmpty = st.nonEmptyRate === null ? 'no searches yet' : `nonempty ${st.nonEmptyRate}% (${st.found}/${st.searches})`;
    checks.push({
      name: 'stats',
      status: 'ok',
      detail: `7d: ${st.totalCreated} created${byAgent ? ` (${byAgent})` : ''}, ${nonEmpty}, active ${st.active}`,
    });

    const autoOn = isAutoConsolidateEnabled(cfg, env);
    const lastAuto = readAutoConsolidateState(cfg.cache);
    const c = cfg.consolidate;
    const modeDesc = c?.provider ? `${c.provider}/${c.model ?? 'default'} (${autoOn ? 'auto-bg' : 'manual'})` : 'session-silent (no custom model)';
    const lastDesc = lastAuto ? `; last=${lastAuto.status} at ${lastAuto.lastAttemptAt.slice(0, 16)}${lastAuto.error ? ` (${lastAuto.error.slice(0, 80)})` : ''}` : '';
    checks.push({
      name: 'consolidate',
      status: lastAuto?.status === 'error' ? 'warn' : 'ok',
      detail: `${modeDesc}${lastDesc}`,
    });
  }

  return {
    ok: checks.every((c) => c.status !== 'error'),
    checks,
    config: { file: cfg.file, vault: cfg.vault, cache: cfg.cache, host: cfg.host, lang: cfg.lang ?? 'zh' },
  };
}

export function renderDoctor(rep: DoctorReport): string {
  const lines = rep.checks.map((c) => `${c.status.toUpperCase().padEnd(5)} ${c.name.padEnd(8)} ${c.detail}`);
  lines.push(rep.ok ? 'doctor: ok' : 'doctor: failed');
  return lines.join('\n');
}
