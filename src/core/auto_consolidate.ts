import { spawn } from 'node:child_process';
import { existsSync, promises as fs, readFileSync } from 'node:fs';
import path from 'node:path';
import type { Config, ConsolidateConfig, ConsolidateProvider } from './config.js';
import { consolidationPlan, isFixed, markConsolidated, type Due } from './consolidate.js';
import { gitSnapshotVault, maintain, type GitSnapshotResult, type MaintainResult } from './maintain.js';
import { isoNow, type Kind, type MemRecord } from './model.js';
import { archive, KNOWLEDGE_KINDS, supersede, update } from './records.js';
import { atomicWrite, parseJson, scanAll } from './vault.js';

const STATE_FILE = 'auto-consolidate.json';
const COOLDOWN_MS = 6 * 3_600_000;
const DEFAULT_TIMEOUT_SEC = 180;
const MAX_OVERVIEW_LINES = 10;
const MAX_OVERVIEW_CHARS = 600;
const MAX_PROMPT_ITEMS = 25;
const SAFE_CLI_ARG = /^[A-Za-z0-9._:/@-]{1,128}$/;

export interface AutoConsolidateState {
  lastAttemptAt: string;
  lastSuccessAt?: string;
  status: 'ok' | 'maintained_only' | 'skipped_not_due' | 'running' | 'error';
  provider?: string;
  model?: string;
  summary?: string;
  appliedCount?: number;
  skippedCount?: number;
  error?: string;
}

export type ConsolidateAction =
  | { op: 'merge'; old_ids: string[]; kind?: Kind; title: string; body: string; topic_key?: string }
  | { op: 'link'; id: string; related: string[] }
  | { op: 'shorten_preference'; id: string; title?: string; body: string }
  | { op: 'archive'; id: string; reason?: string }
  | { op: 'update_overview'; project: string; overview: string }
  | { op: 'skip'; id?: string; reason?: string };

export interface AutoConsolidateOptions {
  dryRun?: boolean;
  force?: boolean;
  provider?: ConsolidateProvider;
  model?: string;
  effort?: string;
  gitSnapshot?: boolean;
  /** Test seam: inject a model invoker without spawning external processes or network */
  invoke?: (prompt: { system: string; user: string; cfg: ConsolidateConfig }) => Promise<string>;
}

export interface AutoConsolidateResult {
  status: 'ok' | 'maintained_only' | 'skipped_not_due' | 'dry_run';
  provider?: string;
  model?: string;
  maintain: MaintainResult;
  preSnapshot?: GitSnapshotResult;
  postSnapshot?: GitSnapshotResult;
  summary?: string;
  applied: { op: string; target: string; resultId?: string }[];
  skipped: { op: string; target: string; reason: string }[];
  consolidatedAt?: string;
}

const statePath = (cacheDir: string) => path.join(cacheDir, STATE_FILE);

export function readAutoConsolidateState(cacheDir: string): AutoConsolidateState | null {
  try {
    const j = parseJson<AutoConsolidateState>(readFileSync(statePath(cacheDir), 'utf8'));
    return j && typeof j === 'object' && typeof j.lastAttemptAt === 'string' ? j : null;
  } catch {
    return null;
  }
}

async function writeState(cacheDir: string, st: AutoConsolidateState): Promise<void> {
  try {
    await atomicWrite(statePath(cacheDir), JSON.stringify(st, null, 2) + '\n');
  } catch {
    // fail-open
  }
}

/** One-line notice for brief ONLY when the latest background consolidation failed and has not recovered. */
export function readAutoConsolidateWarning(cfg: Pick<Config, 'cache' | 'lang'>): string | null {
  const st = readAutoConsolidateState(cfg.cache);
  if (!st || st.status !== 'error' || !st.error) return null;
  const err = st.error.slice(0, 140).replace(/\s+/g, ' ');
  return cfg.lang === 'en'
    ? `[amem] last background consolidation failed (${st.provider ?? 'auto'}/${st.model ?? 'default'}): ${err}. Run amem consolidate --auto --dry-run to inspect.`
    : `[amem] 上次静默整理失败（${st.provider ?? 'auto'}/${st.model ?? 'default'}）：${err}。运行 amem consolidate --auto --dry-run 排查。`;
}

/** True when automatic background consolidation is enabled in config and not suppressed by env. */
export function isAutoConsolidateEnabled(cfg: Pick<Config, 'consolidate'>, env: Record<string, string | undefined> = process.env): boolean {
  if (env.AMEM_SKIP_AUTO_CONSOLIDATE === '1') return false;
  return !!cfg.consolidate?.provider && cfg.consolidate.auto !== false;
}

/**
 * Non-blocking detached spawn from `brief --hook` when consolidation is due.
 * Protected by a 6-hour cooldown written before spawning so concurrent sessions never stampede.
 */
export async function maybeSpawnAutoConsolidate(
  cfg: Config,
  cliEntry: string,
  due: Due,
  env: Record<string, string | undefined> = process.env,
): Promise<boolean> {
  if (!due.due || !isAutoConsolidateEnabled(cfg, env)) return false;
  const prev = readAutoConsolidateState(cfg.cache);
  if (prev) {
    const elapsed = Date.now() - (Date.parse(prev.lastAttemptAt) || 0);
    if (elapsed >= 0 && elapsed < COOLDOWN_MS) return false;
  }
  await writeState(cfg.cache, {
    ...(prev?.lastSuccessAt ? { lastSuccessAt: prev.lastSuccessAt } : {}),
    lastAttemptAt: isoNow(cfg.timezone),
    status: 'running',
    provider: cfg.consolidate?.provider,
    model: cfg.consolidate?.model,
  });
  try {
    const args = [cliEntry, 'consolidate', '--auto', '--quiet', '--vault', cfg.vault, '--host', cfg.host];
    if (cfg.lang) args.push('--lang', cfg.lang);
    const child = spawn(process.execPath, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: { ...env, AMEM_CACHE: cfg.cache, AMEM_SKIP_AUTO_CONSOLIDATE: '1' },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}

function spawnWithStdin(
  bin: string,
  args: string[],
  stdinText: string,
  timeoutMs: number,
  env: Record<string, string | undefined>,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...env, AMEM_SKIP_AUTO_CONSOLIDATE: '1' },
    });
    let out = '';
    let err = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill();
      reject(new Error(`model runner timed out after ${Math.round(timeoutMs / 1000)}s`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (d) => (out += d));
    child.stderr.on('data', (d) => (err += d));
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(e);
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`${bin} exited ${code}: ${(err || out).trim().slice(0, 300)}`));
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function assertSafeCliArg(val: string, label: string): string {
  if (!SAFE_CLI_ARG.test(val)) throw new Error(`unsafe ${label} value for CLI invocation: ${JSON.stringify(val)}`);
  return val;
}

/** Invoke the user-configured custom model backend; prompt is always passed on stdin or HTTP JSON body. */
export async function invokeConsolidationModel(
  c: ConsolidateConfig,
  system: string,
  user: string,
  env: Record<string, string | undefined> = process.env,
): Promise<string> {
  const provider = c.provider;
  if (!provider) throw new Error('consolidate.provider is not configured');
  const timeoutMs = Math.max(10, c.timeoutSec ?? DEFAULT_TIMEOUT_SEC) * 1000;
  const combinedPrompt = `${system}\n\n${user}\n`;

  switch (provider) {
    case 'pi': {
      const args = ['--no-session', '--no-tools', '-p'];
      if (c.model) args.push('--model', assertSafeCliArg(c.model, 'consolidate.model'));
      // On Windows, `pi` is an npm .cmd shim; launch through cmd.exe with simple validated flags and prompt on stdin.
      if (process.platform === 'win32') return spawnWithStdin('cmd.exe', ['/d', '/c', 'pi', ...args], combinedPrompt, timeoutMs, env);
      return spawnWithStdin('pi', args, combinedPrompt, timeoutMs, env);
    }
    case 'agy': {
      const args = ['-p', '--disable-slash-commands', '--output-format', 'text'];
      if (c.model) args.push('--model', c.model);
      if (c.effort) args.push('--effort', assertSafeCliArg(c.effort, 'consolidate.effort'));
      return spawnWithStdin('agy', args, combinedPrompt, timeoutMs, env);
    }
    case 'claude': {
      const args = ['-p', '--tools', ''];
      if (c.model) args.push('--model', assertSafeCliArg(c.model, 'consolidate.model'));
      if (process.platform === 'win32') return spawnWithStdin('cmd.exe', ['/d', '/c', 'claude', ...args], combinedPrompt, timeoutMs, env);
      return spawnWithStdin('claude', args, combinedPrompt, timeoutMs, env);
    }
    case 'openai': {
      const baseUrl = (c.baseUrl ?? 'https://api.openai.com/v1').replace(/\/+$/, '');
      const model = c.model;
      if (!model) throw new Error('consolidate.model is required when provider="openai"');
      const keyEnv = c.apiKeyEnv ?? 'OPENAI_API_KEY';
      const apiKey = env[keyEnv];
      if (!apiKey) throw new Error(`missing API key env ${keyEnv} for provider="openai"`);
      const res = await fetch(`${baseUrl}/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify({
          model,
          temperature: 0.1,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: system },
            { role: 'user', content: user },
          ],
        }),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      if (!res.ok) throw new Error(`openai HTTP ${res.status}: ${text.slice(0, 300)}`);
      const j = JSON.parse(text) as { choices?: { message?: { content?: string } }[] };
      const content = j.choices?.[0]?.message?.content;
      if (!content) throw new Error('openai response missing choices[0].message.content');
      return content;
    }
    case 'command': {
      if (!c.command?.length) throw new Error('consolidate.command array is required when provider="command"');
      const [bin, ...rest] = c.command.map((part) => part.replaceAll('{model}', c.model ?? ''));
      return spawnWithStdin(bin, rest, combinedPrompt, timeoutMs, env);
    }
  }
}

/** Extract the top-level JSON object from model output (tolerating markdown ```json fences or leading/trailing prose). */
export function extractJsonObject(raw: string): { actions: ConsolidateAction[]; summary?: string } {
  const trimmed = raw.trim();
  const candidates: string[] = [trimmed];
  const fence = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fence) candidates.unshift(fence[1].trim());
  const firstBrace = trimmed.indexOf('{');
  const lastBrace = trimmed.lastIndexOf('}');
  if (firstBrace >= 0 && lastBrace > firstBrace) candidates.push(trimmed.slice(firstBrace, lastBrace + 1));

  for (const c of candidates) {
    try {
      const parsed = JSON.parse(c) as { actions?: unknown; summary?: unknown };
      if (parsed && typeof parsed === 'object' && Array.isArray(parsed.actions)) {
        return {
          actions: parsed.actions as ConsolidateAction[],
          ...(typeof parsed.summary === 'string' && { summary: parsed.summary }),
        };
      }
    } catch {
      // try next extraction heuristic
    }
  }
  throw new Error(`model did not return valid JSON with an "actions" array (got: ${trimmed.slice(0, 200)})`);
}

function buildPrompts(
  plan: Awaited<ReturnType<typeof consolidationPlan>>,
  all: MemRecord[],
): { system: string; user: string } {
  const byId = new Map(all.map((r) => [r.meta.id, r]));
  const snippet = (id: string, max = 320) => {
    const r = byId.get(id);
    if (!r) return '';
    const b = r.body.trim().replace(/\s+/g, ' ');
    return b.length > max ? b.slice(0, max - 1) + '…' : b;
  };
  const payload = {
    new_items: plan.items.slice(0, MAX_PROMPT_ITEMS).map((it) => ({
      id: it.id,
      kind: it.kind,
      scope: it.scope,
      title: it.title,
      ...(it.fixed && { fixed: true }),
      body: snippet(it.id, 360),
      neighbors: it.neighbors.slice(0, 2).map((n) => ({
        id: n.id,
        kind: n.kind,
        title: n.title,
        fixed: byId.get(n.id) ? isFixed(byId.get(n.id)!) : false,
        body: snippet(n.id, 260),
      })),
    })),
    long_preferences: plan.longPreferences
      .filter((p) => !p.fixed)
      .slice(0, 10)
      .map((p) => ({ id: p.id, title: p.title, body: snippet(p.id, 500) })),
    expired: plan.expired.slice(0, 10),
    stale_overviews: plan.staleOverviews.slice(0, 4).map((ov) => {
      const card = byId.get(ov.id);
      const topRecs = all
        .filter((r) => r.meta.status === 'active' && KNOWLEDGE_KINDS.includes(r.meta.kind) && r.meta.projects?.includes(ov.project))
        .slice(0, 15)
        .map((r) => `[${r.meta.kind}] ${r.meta.title}`);
      return {
        project: ov.project,
        current_overview: card?.body.trim().slice(0, 400) ?? '',
        sample_titles: topRecs,
      };
    }),
  };

  const system = [
    'You are the silent memory consolidator for amem. Output ONLY one valid JSON object with keys "summary" (string) and "actions" (array). Do not output prose outside JSON and do not call tools.',
    'Strict safety rules:',
    '1. NEVER merge, archive, or shorten any record marked fixed=true.',
    '2. Only emit "merge" when two or more records genuinely cover the same rule/bug/fact (not merely related). Preserve all concrete thresholds, numbers, paths, and constraints in the merged body.',
    '3. When two records are related but distinct, emit "link" instead of "merge".',
    '4. For "shorten_preference", compress the first paragraph into one crisp sentence (<=120 chars) while keeping every hard rule.',
    '5. For "update_overview", write a compact <=8 line Chinese project overview (architecture/key rules/main boundaries) from sample_titles.',
    '6. If an item needs no action, omit it or emit {"op":"skip","id":"...","reason":"..."}.',
    'Allowed action schemas:',
    '- {"op":"merge","old_ids":["id1","id2"],"kind":"lesson|decision|fact|preference","title":"...","body":"...","topic_key":"optional/key"}',
    '- {"op":"link","id":"id1","related":["id2"]}',
    '- {"op":"shorten_preference","id":"pref_...","title":"...","body":"..."}',
    '- {"op":"archive","id":"...","reason":"..."}',
    '- {"op":"update_overview","project":"project_id","overview":"..."}',
    '- {"op":"skip","id":"...","reason":"..."}',
  ].join('\n');

  return { system, user: JSON.stringify(payload) };
}

function capOverview(text: string): string {
  const lines = text.trim().split(/\r?\n/).map((l) => l.trimEnd()).filter((l) => l.trim()).slice(0, MAX_OVERVIEW_LINES);
  const joined = lines.join('\n');
  return joined.length > MAX_OVERVIEW_CHARS ? joined.slice(0, MAX_OVERVIEW_CHARS - 1).trimEnd() + '…' : joined;
}

/**
 * Run silent maintenance + (when due and configured) custom-model semantic consolidation.
 * Every mutation goes through amem's own validated core APIs with pre/post local git snapshots.
 */
export async function autoConsolidate(cfg: Config, opts: AutoConsolidateOptions = {}): Promise<AutoConsolidateResult> {
  const dryRun = opts.dryRun === true;
  const eff: ConsolidateConfig = {
    ...(cfg.consolidate ?? {}),
    ...(opts.provider && { provider: opts.provider }),
    ...(opts.model && { model: opts.model }),
    ...(opts.effort && { effort: opts.effort }),
    ...(opts.gitSnapshot !== undefined && { gitSnapshot: opts.gitSnapshot }),
  };
  const cfgWithEff: Config = { ...cfg, consolidate: eff };
  const wantGit = eff.gitSnapshot ?? true;
  const prevState = readAutoConsolidateState(cfg.cache);

  try {
    const maint = await maintain(cfgWithEff, { dryRun, gitSnapshot: wantGit });
    const plan = await consolidationPlan(cfgWithEff);
    if (!opts.force && !plan.due) {
      if (!dryRun) {
        await writeState(cfg.cache, {
          ...(prevState?.lastSuccessAt ? { lastSuccessAt: prevState.lastSuccessAt } : {}),
          lastAttemptAt: isoNow(cfg.timezone),
          status: 'skipped_not_due',
          provider: eff.provider,
          model: eff.model,
        });
      }
      return { status: 'skipped_not_due', provider: eff.provider, model: eff.model, maintain: maint, applied: [], skipped: [] };
    }

    const hasSemanticWork =
      plan.items.length > 0 ||
      plan.longPreferences.some((p) => !p.fixed) ||
      plan.expired.length > 0 ||
      plan.staleOverviews.length > 0;

    if (!hasSemanticWork) {
      let consolidatedAt: string | undefined;
      if (!dryRun) {
        consolidatedAt = await markConsolidated(cfgWithEff);
        await writeState(cfg.cache, {
          lastAttemptAt: isoNow(cfg.timezone),
          lastSuccessAt: consolidatedAt,
          status: 'maintained_only',
          provider: eff.provider,
          model: eff.model,
          summary: 'deterministic maintenance cleared all due triggers',
          appliedCount: 0,
          skippedCount: 0,
        });
      }
      return {
        status: dryRun ? 'dry_run' : 'maintained_only',
        provider: eff.provider,
        model: eff.model,
        maintain: maint,
        summary: 'deterministic maintenance cleared all due triggers',
        applied: [],
        skipped: [],
        ...(consolidatedAt && { consolidatedAt }),
      };
    }

    if (!eff.provider && !opts.invoke) {
      throw new Error('no consolidate.provider configured: set consolidate.provider in config or pass --provider');
    }

    const all = await scanAll(cfgWithEff);
    const byId = new Map(all.map((r) => [r.meta.id, r]));
    const { system, user } = buildPrompts(plan, all);
    const raw = opts.invoke ? await opts.invoke({ system, user, cfg: eff }) : await invokeConsolidationModel(eff, system, user);
    const parsed = extractJsonObject(raw);

    const applied: AutoConsolidateResult['applied'] = [];
    const skipped: AutoConsolidateResult['skipped'] = [];
    const agentCfg: Config = { ...cfgWithEff, agent: 'amem-consolidator' };

    let preSnapshot: GitSnapshotResult | undefined;
    const mutatingActions = parsed.actions.filter((a) => a && a.op && a.op !== 'skip');
    if (!dryRun && wantGit && mutatingActions.length > 0 && !maint.snapshot.committed) {
      preSnapshot = gitSnapshotVault(cfg.vault, 'amem: pre-auto-consolidate snapshot');
    }

    for (const act of parsed.actions) {
      if (!act || typeof act !== 'object' || typeof act.op !== 'string') continue;
      if (act.op === 'skip') {
        skipped.push({ op: 'skip', target: act.id ?? '', reason: act.reason ?? 'skipped by model' });
        continue;
      }
      try {
        switch (act.op) {
          case 'merge': {
            const oldIds = [...new Set((act.old_ids ?? []).filter((x): x is string => typeof x === 'string' && x.length > 0))];
            if (oldIds.length < 2 || !act.title?.trim() || !act.body?.trim()) {
              skipped.push({ op: 'merge', target: oldIds.join(','), reason: 'invalid merge payload' });
              continue;
            }
            const recs = oldIds.map((id) => byId.get(id));
            if (recs.some((r) => !r || r.meta.status !== 'active' || r.meta.private || r.meta.kind === 'project' || isFixed(r))) {
              skipped.push({ op: 'merge', target: oldIds.join(','), reason: 'target missing, inactive, private, project, or fixed' });
              continue;
            }
            if (dryRun) {
              applied.push({ op: 'merge', target: oldIds.join(',') });
              continue;
            }
            const created = await supersede(agentCfg, oldIds, {
              kind: act.kind && KNOWLEDGE_KINDS.includes(act.kind) ? act.kind : undefined,
              title: act.title,
              body: act.body,
              topic_key: act.topic_key,
              force: true,
            });
            applied.push({ op: 'merge', target: oldIds.join(','), resultId: created.meta.id });
            break;
          }
          case 'link': {
            const rels = (act.related ?? []).filter((x): x is string => typeof x === 'string' && byId.has(x) && x !== act.id);
            if (!act.id || !byId.has(act.id) || !rels.length) {
              skipped.push({ op: 'link', target: act.id ?? '', reason: 'invalid id or related targets' });
              continue;
            }
            if (dryRun) {
              applied.push({ op: 'link', target: `${act.id}->${rels.join(',')}` });
              continue;
            }
            await update(agentCfg, act.id, { related: rels });
            applied.push({ op: 'link', target: `${act.id}->${rels.join(',')}` });
            break;
          }
          case 'shorten_preference': {
            const rec = act.id ? byId.get(act.id) : undefined;
            if (!rec || rec.meta.status !== 'active' || rec.meta.kind !== 'preference' || rec.meta.private || isFixed(rec) || !act.body?.trim()) {
              skipped.push({ op: 'shorten_preference', target: act.id ?? '', reason: 'target missing, non-preference, or fixed' });
              continue;
            }
            if (dryRun) {
              applied.push({ op: 'shorten_preference', target: act.id });
              continue;
            }
            const rep = await supersede(agentCfg, [act.id], {
              kind: 'preference',
              title: act.title?.trim() || rec.meta.title,
              body: act.body,
              force: true,
            });
            applied.push({ op: 'shorten_preference', target: act.id, resultId: rep.meta.id });
            break;
          }
          case 'archive': {
            const rec = act.id ? byId.get(act.id) : undefined;
            if (!rec || (rec.meta.status !== 'active' && rec.meta.status !== 'superseded') || rec.meta.private || rec.meta.kind === 'project' || isFixed(rec)) {
              skipped.push({ op: 'archive', target: act.id ?? '', reason: 'target missing, private, project, or fixed' });
              continue;
            }
            if (dryRun) {
              applied.push({ op: 'archive', target: act.id });
              continue;
            }
            await archive(agentCfg, act.id);
            applied.push({ op: 'archive', target: act.id });
            break;
          }
          case 'update_overview': {
            const prjId = `prj_${act.project}`;
            const card = byId.get(prjId);
            if (!card || card.meta.kind !== 'project' || card.meta.status !== 'active' || !act.overview?.trim()) {
              skipped.push({ op: 'update_overview', target: act.project ?? '', reason: 'project card missing or empty overview' });
              continue;
            }
            const body = capOverview(act.overview);
            if (dryRun) {
              applied.push({ op: 'update_overview', target: prjId });
              continue;
            }
            await update(agentCfg, prjId, { body }, { byHuman: true });
            applied.push({ op: 'update_overview', target: prjId });
            break;
          }
          default:
            skipped.push({ op: String((act as { op: unknown }).op), target: '', reason: 'unsupported op' });
        }
      } catch (e) {
        skipped.push({ op: act.op, target: '', reason: (e as Error).message });
      }
    }

    if (dryRun) {
      return {
        status: 'dry_run',
        provider: eff.provider,
        model: eff.model,
        maintain: maint,
        summary: parsed.summary,
        applied,
        skipped,
      };
    }

    const consolidatedAt = await markConsolidated(cfgWithEff);
    let postSnapshot: GitSnapshotResult | undefined;
    if (wantGit && (applied.length > 0 || maint.archivedExpired.length > 0 || maint.archivedJournals.length > 0 || maint.repairedPointers.length > 0)) {
      postSnapshot = gitSnapshotVault(cfg.vault, `amem: auto-consolidate (${applied.length} semantic, ${maint.archivedExpired.length + maint.archivedJournals.length} archived)`);
    }
    await writeState(cfg.cache, {
      lastAttemptAt: isoNow(cfg.timezone),
      lastSuccessAt: consolidatedAt,
      status: 'ok',
      provider: eff.provider,
      model: eff.model,
      summary: parsed.summary,
      appliedCount: applied.length,
      skippedCount: skipped.length,
    });
    return {
      status: 'ok',
      provider: eff.provider,
      model: eff.model,
      maintain: maint,
      preSnapshot,
      postSnapshot,
      summary: parsed.summary,
      applied,
      skipped,
      consolidatedAt,
    };
  } catch (e) {
    if (!dryRun) {
      await writeState(cfg.cache, {
        ...(prevState?.lastSuccessAt ? { lastSuccessAt: prevState.lastSuccessAt } : {}),
        lastAttemptAt: isoNow(cfg.timezone),
        status: 'error',
        provider: eff.provider,
        model: eff.model,
        error: (e as Error).message,
      });
    }
    throw e;
  }
}
