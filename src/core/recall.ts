import path from 'node:path';
import type { Config } from './config.js';
import { lookupSessionProject, readCacheJson, sanitize, SESSION_TTL_MS } from './brief.js';
import { resolveProject } from './project.js';
import { search } from './search.js';
import { atomicWrite, scanAll } from './vault.js';

// Raw user prompts are long sentences, so BM25 sums many common bigrams; below this score hits were mostly noise
// (probed 2026-12-15 on ~330 records: off-topic prompts top out near 10-18, on-topic ones 19-36).
// shortcut: absolute floor tuned on this vault's size; a much smaller or larger vault shifts BM25 scores, re-probe then.
const MIN_SCORE = 18;
const REL_TOP = 0.6;
const MAX_HITS = 3;
const MAX_PROMPT = 500;

type SeenMap = Record<string, { ids: string[]; at: number }>;

export interface RecallContext {
  prompt: string;
  cwd: string;
  sessionId?: string;
  env?: Record<string, string | undefined>;
  /** ids already shown this session (Pi keeps them in memory); without it the session id keys a cache file */
  seen?: Set<string>;
}

/**
 * Per-prompt recall for prompt-submit hooks: titles of the few records that clearly match the user's message,
 * each shown once per session. Preferences are skipped (the brief already carries them). '' = nothing to add.
 */
export async function recall(cfg: Config, ctx: RecallContext): Promise<{ text: string; ids: string[] }> {
  // drop a leading slash command (agy plan mode sends "/plan <text>"); its arguments still count
  const prompt = ctx.prompt.trim().replace(/^\/\S*\s*/, '').slice(0, MAX_PROMPT);
  if (!prompt) return { text: '', ids: [] };
  const all = await scanAll(cfg);
  const projectId = (await resolveProject(cfg, ctx.cwd, ctx.env ?? process.env, all)).projectId ?? (await lookupSessionProject(cfg.cache, ctx.sessionId));
  const hits = await search(cfg, { text: prompt, kinds: ['lesson', 'decision', 'fact', 'journal'], projectId, limit: MAX_HITS * 3 }, all);
  const seenFile = path.join(cfg.cache, 'recall-seen.json');
  const map = ctx.seen || !ctx.sessionId ? null : ((await readCacheJson<SeenMap>(seenFile)) ?? {});
  const seen = ctx.seen ?? new Set(ctx.sessionId ? (map?.[ctx.sessionId]?.ids ?? []) : []);
  const floor = Math.max(MIN_SCORE, (hits[0]?.score ?? 0) * REL_TOP);
  const pick = hits.filter((h) => h.score >= floor && !seen.has(h.id)).slice(0, MAX_HITS);
  if (!pick.length) return { text: '', ids: [] };
  for (const h of pick) seen.add(h.id);
  if (map && ctx.sessionId) {
    const now = Date.now();
    const next: SeenMap = {};
    for (const [k, v] of Object.entries(map)) if (v && Array.isArray(v.ids) && now - v.at <= SESSION_TTL_MS) next[k] = v;
    next[ctx.sessionId] = { ids: [...seen], at: now };
    // fail-open: sandboxed hooks (e.g. Codex) may not be able to write to cache; worst case a title repeats
    await atomicWrite(seenFile, JSON.stringify(next)).catch(() => {});
  }
  const head =
    cfg.lang === 'en'
      ? '[amem] Memory that may relate to this message (titles only; amem_get <id> for the full text, ignore if unrelated):'
      : '[amem] 可能与这条消息相关的记忆（只列标题；需要时 amem_get <id> 取全文，不相关就忽略）：';
  return { text: sanitize([head, ...pick.map((h) => `- ${h.id} ${h.title}`)].join('\n')), ids: pick.map((h) => h.id) };
}
