import { constants as fsConstants, promises as fs } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isAutoConsolidateEnabled,
  MAX_CONSECUTIVE_ERRORS,
  readAutoConsolidateState,
  type AutoConsolidateState,
} from './auto_consolidate.js';
import { brief, BUDGET } from './brief.js';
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

  const build = await buildCheck();
  if (build) checks.push(build);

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
    const consecErrors = lastAuto?.consecutiveErrors ?? (lastAuto?.status === 'error' ? 1 : 0);
    const errDesc = consecErrors > 0
      ? `; consecutiveErrors=${consecErrors}${consecErrors >= MAX_CONSECUTIVE_ERRORS ? ' (paused; run amem consolidate --auto to reset)' : ''}`
      : '';
    const lastDesc = lastAuto
      ? `; last=${lastAuto.status} at ${lastAuto.lastAttemptAt.slice(0, 16)}${lastAuto.error ? ` (${lastAuto.error.slice(0, 80)})` : ''}${errDesc}${summarizeAppliedActions(lastAuto.appliedActions)}`
      : '';
    checks.push({
      name: 'consolidate',
      status: lastAuto?.status === 'error' || consecErrors > 0 ? 'warn' : 'ok',
      detail: `${modeDesc}${lastDesc}`,
    });

    const codexBrief = await brief(cfg, { agent: 'codex', cwd, maxChars: BUDGET.codex, env, subagent: false });
    const cutHard = codexBrief.stats.cut.some((x) => x.startsWith('index:') || x.startsWith('pref:'));
    checks.push({
      name: 'brief',
      status: cutHard ? 'warn' : 'ok',
      detail: `codex ${codexBrief.stats.chars}/${codexBrief.stats.budget} chars (pref=${codexBrief.stats.pref}, journal=${codexBrief.stats.journal}, index=${codexBrief.stats.index}, cut=${codexBrief.stats.cut.join(',') || 'none'})`,
    });
  }

  return {
    ok: checks.every((c) => c.status !== 'error'),
    checks,
    config: { file: cfg.file, vault: cfg.vault, cache: cfg.cache, host: cfg.host, lang: cfg.lang ?? 'zh' },
  };
}

function summarizeAppliedActions(actions?: AutoConsolidateState['appliedActions']): string {
  if (!actions?.length) return '';
  const counts = new Map<string, number>();
  for (const a of actions) counts.set(a.op, (counts.get(a.op) ?? 0) + 1);
  const byOp = [...counts.entries()].map(([op, n]) => `${n} ${op}`).join(', ');
  const refs = actions.slice(0, 3).map((a) => a.resultId ?? a.target);
  const tail = actions.length > 3 ? `, +${actions.length - 3}` : '';
  return `; last applied: ${byOp} [${refs.join(', ')}${tail}]`;
}

/** Source checkout only: hooks and MCP run dist/, so a src file without a newer dist twin means edits never took effect. */
async function buildCheck(): Promise<Check | null> {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  let files: string[];
  try {
    files = (await fs.readdir(path.join(root, 'src'), { recursive: true })).filter((f) => f.endsWith('.ts') && !f.endsWith('.d.ts'));
  } catch {
    return null; // installed package: no src/
  }
  const stale: string[] = [];
  for (const f of files) {
    const src = await fs.stat(path.join(root, 'src', f));
    const out = await fs.stat(path.join(root, 'dist', f.replace(/\.ts$/, '.js'))).catch(() => null);
    if (!out || out.mtimeMs < src.mtimeMs) stale.push(f.replaceAll('\\', '/'));
  }
  return stale.length
    ? { name: 'build', status: 'warn', detail: `dist older than src (${stale.slice(0, 3).join(', ')}${stale.length > 3 ? ` +${stale.length - 3}` : ''}): run npm run build, then restart sessions` }
    : { name: 'build', status: 'ok', detail: `dist up to date (${files.length} files)` };
}

export function renderDoctor(rep: DoctorReport): string {
  const lines = rep.checks.map((c) => `${c.status.toUpperCase().padEnd(5)} ${c.name.padEnd(8)} ${c.detail}`);
  lines.push(rep.ok ? 'doctor: ok' : 'doctor: failed');
  return lines.join('\n');
}
