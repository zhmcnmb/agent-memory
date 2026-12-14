import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { withLock } from './lock.js';
import { isExpired, isoNow, isStale, type MemRecord } from './model.js';
import { search } from './search.js';
import { atomicWrite, scanAll } from './vault.js';

/** Like a persona refresh every N memories: unattended writes pile up, so an agent folds them together periodically. */
export const NEW_TRIGGER = 20;
/** Global preferences are injected everywhere; keep them well under the smallest brief budget (codex 4500). */
export const PREF_CHARS_TRIGGER = 2700;
const MERGEABLE = ['preference', 'lesson', 'decision', 'fact'];

const firstPara = (body: string, max: number) => {
  const p = body.trim().split(/\n\s*\n/)[0].replace(/\s*\n\s*/g, ' ');
  return p.length > max ? p.slice(0, max - 1) + '…' : p;
};
/** The exact line brief injects for a preference. */
export const prefLine = (r: MemRecord) => `- ${r.meta.title}：${firstPara(r.body, 300)}`;

const specPath = (cfg: Pick<Config, 'vault'>) => path.join(cfg.vault, '.amv.json');

async function readSpec(cfg: Pick<Config, 'vault'>, { strict = false } = {}): Promise<Record<string, unknown>> {
  const f = specPath(cfg);
  if (!existsSync(f)) return {};
  try {
    const j = JSON.parse(await fs.readFile(f, 'utf8'));
    if (j && typeof j === 'object' && !Array.isArray(j)) return j as Record<string, unknown>;
    throw new Error('.amv.json must be a JSON object');
  } catch (e) {
    if (strict) throw e;
    return {}; // corrupt .amv.json must not take down brief; lint/doctor report it
  }
}

export interface Due {
  due: boolean;
  reasons: string[];
  since: string | null;
  added: number;
  globalPrefChars: number;
}

export async function consolidationDue(cfg: Pick<Config, 'vault'> & { lang?: Config['lang'] }, all?: MemRecord[]): Promise<Due> {
  all ??= await scanAll(cfg);
  const since = ((await readSpec(cfg)).consolidated_at as string | undefined) ?? null;
  const t0 = since ? Date.parse(since) : 0;
  // what brief would inject: expired and private records do not count
  const live = all.filter((r) => r.meta.status === 'active' && MERGEABLE.includes(r.meta.kind) && !r.meta.private && !isExpired(r.meta));
  const added = live.filter((r) => (Date.parse(r.meta.created) || 0) > t0).length;
  const globalPrefChars = live.filter((r) => r.meta.kind === 'preference' && r.meta.scope === 'global').reduce((n, r) => n + prefLine(r).length + 1, 0);
  const en = cfg.lang === 'en';
  const reasons = [];
  if (added >= NEW_TRIGGER) reasons.push(en ? `${added} new records` : `新增 ${added} 条`);
  if (globalPrefChars > PREF_CHARS_TRIGGER) reasons.push(en ? `global preferences ${globalPrefChars} chars` : `全局偏好 ${globalPrefChars} 字符`);
  return { due: reasons.length > 0, reasons, since, added, globalPrefChars };
}

export interface PlanItem {
  id: string;
  kind: string;
  title: string;
  agent: string;
  scope: string;
  head: string;
  /** same-kind BM25 neighbours; lexical similarity misses paraphrased duplicates, so the agent judges */
  neighbors: { id: string; title: string; score: number }[];
}

/** Records added since the last consolidation, each with its likely duplicates, for an agent to merge with amem_supersede. */
type Ref = { id: string; title: string };
export async function consolidationPlan(
  cfg: Pick<Config, 'vault'> & { lang?: Config['lang'] },
): Promise<Due & { items: PlanItem[]; longPreferences: (Ref & { chars: number })[]; expired: (Ref & { valid_until: string })[]; staleFacts: (Ref & { verified_at: string })[] }> {
  const all = await scanAll(cfg);
  const due = await consolidationDue(cfg, all);
  const t0 = due.since ? Date.parse(due.since) : 0;
  const live = all.filter((r) => r.meta.status === 'active' && MERGEABLE.includes(r.meta.kind) && !r.meta.private);
  const items: PlanItem[] = [];
  for (const r of live.filter((r) => (Date.parse(r.meta.created) || 0) > t0 && !isExpired(r.meta))) {
    const hits = await search(cfg as Config, { text: `${r.meta.title}\n${firstPara(r.body, 300)}`, kinds: [r.meta.kind], limit: 4 }, live);
    items.push({
      id: r.meta.id,
      kind: r.meta.kind,
      title: r.meta.title,
      agent: r.meta.source.agent,
      scope: r.meta.scope === 'project' ? `project:${r.meta.projects?.join(',')}` : r.meta.scope,
      head: firstPara(r.body, 150),
      neighbors: hits.filter((h) => h.id !== r.meta.id).slice(0, 3).map((h) => ({ id: h.id, title: h.title, score: h.score })),
    });
  }
  const longPreferences = live
    .filter((r) => r.meta.kind === 'preference' && firstPara(r.body, 1000).length > 150)
    .map((r) => ({ id: r.meta.id, title: r.meta.title, chars: firstPara(r.body, 1000).length }));
  // still active but past valid_until / unverified for 90 days: renew, supersede or archive
  const expired = live.filter((r) => isExpired(r.meta)).map((r) => ({ id: r.meta.id, title: r.meta.title, valid_until: r.meta.valid_until! }));
  const staleFacts = live.filter((r) => isStale(r.meta)).map((r) => ({ id: r.meta.id, title: r.meta.title, verified_at: r.meta.verified_at! }));
  return { ...due, items, longPreferences, expired, staleFacts };
}

export async function markConsolidated(cfg: Pick<Config, 'vault' | 'cache'>): Promise<string> {
  return withLock(cfg.cache, async () => {
    const at = isoNow();
    await atomicWrite(specPath(cfg), JSON.stringify({ ...(await readSpec(cfg, { strict: true })), consolidated_at: at }, null, 2) + '\n');
    return at;
  });
}
