#!/usr/bin/env node
/**
 * amem-mcp: minimal stdio MCP server (JSON-RPC 2.0, newline-delimited). Tools only.
 * approve / archive / import are deliberately absent: those are human or batch operations (architecture 7.3, 11).
 */
import { existsSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { brief } from '../core/brief.js';
import { consolidationPlan, markConsolidated } from '../core/consolidate.js';
import { expandHome, loadConfig, type Config } from '../core/config.js';
import { addJournal, journalEntries, renderJournal } from '../core/journal.js';
import { today, type Kind, type MemRecord } from '../core/model.js';
import { BACKGROUND_KINDS, backgroundKinds, backgroundView, independentAt, INDEPENDENT_TOOLS } from '../core/independent.js';
import { buildGraph } from '../core/links.js';
import { maintain } from '../core/maintain.js';
import { resolveCanonicalProject } from '../core/project.js';
import { AmemError, get, remember, supersede, update, type Patch } from '../core/records.js';
import { reinforceIds } from '../core/reinforce.js';
import { hasPolarityConflict, search, similarity } from '../core/search.js';
import { recordStat } from '../core/stats.js';
import { scanAll } from '../core/vault.js';

const VERSION = '0.0.1';
const str = { type: 'string' } as const;
const strs = { type: 'array', items: { type: 'string' } } as const;
const DATA_KINDS = ['preference', 'lesson', 'decision', 'fact'];

// Tool schemas sit in every session's context: keep descriptions short; field docs live once, in amem_remember.
// new records derive scope from projects/platforms; only update/supersede may set it explicitly
const recordFields = {
  projects: strs,
  platforms: { ...strs, description: 'windows, linux, python…' },
  confidence: { type: 'string', enum: ['verified', 'inferred'] },
  verified_at: { ...str, description: 'YYYY-MM-DD, required for fact' },
  valid_until: { type: ['string', 'null'], description: 'YYYY-MM-DD last valid day, only if it surely expires; null clears' },
  topic_key: { type: ['string', 'null'], description: 'stable key for evolving topics (e.g. camera05/thresholds); writing again auto-supersedes previous active entry' },
  related: { ...strs, description: 'ids of records that belong with this one' },
  evidence: { ...strs, description: 'project-relative path:line or URL; no local absolute paths' },
  tags: strs,
};
// same names without the docs (update/supersede say "Fields as amem_remember")
const bare = {
  scope: { type: 'string', enum: ['global', 'project', 'platform'] },
  ...Object.fromEntries(
    Object.entries(recordFields).map(([k, v]) => [k, 'enum' in v ? { type: v.type, enum: v.enum } : { type: v.type, ...('items' in v && { items: v.items }) }]),
  ),
};
const KIND_ENUM = { type: 'array', items: { type: 'string', enum: [...DATA_KINDS, 'journal'] } };

export const TOOLS = [
  { name: 'amem_brief', description: 'Session context for a project (hosts with a start hook already have it).', inputSchema: { type: 'object', properties: { cwd: { ...str, description: 'your workspace directory' } }, required: ['cwd'] } },
  {
    name: 'amem_search',
    description: 'Search shared memory before debugging, changing conventions, on unfamiliar modules or errors, when changing direction, or when the user mentions earlier work. Query with the task\'s own words (Chinese as the user said it) plus module/tool names; if nothing relevant comes back, rephrase once.',
    inputSchema: { type: 'object', properties: { query: str, kinds: KIND_ENUM, project: { ...str, description: 'boost this project (id from the brief header)' }, limit: { type: 'integer' }, expand: { type: 'boolean', description: 'show links for the top 3' } }, required: ['query'] },
  },
  { name: 'amem_get', description: 'Full records with links. id or ids (≤10).', inputSchema: { type: 'object', properties: { id: str, ids: { ...strs, maxItems: 10 } } } },
  {
    name: 'amem_remember',
    description: 'Save a reusable lesson/decision/fact, or a preference the user stated as a lasting rule (injected everywhere). Body: one-line conclusion, then **Why:**/**How to apply:**/**证据:**. Returns possible_duplicates instead of writing (then update/supersede, or force) or neighbors (link real ones via amem_update related).',
    inputSchema: { type: 'object', properties: { kind: { type: 'string', enum: DATA_KINDS }, title: str, body: str, ...recordFields, supersedes: strs, force: { type: 'boolean' } }, required: ['kind', 'title', 'body'] },
  },
  {
    name: 'amem_update',
    description: 'Edit your own active record (others\' and preferences: amem_supersede). related is added to existing links and alone works on any record; other lists replace. Fields as amem_remember.',
    inputSchema: { type: 'object', properties: { id: str, title: str, body: str, ...bare }, required: ['id'] },
  },
  {
    name: 'amem_supersede',
    description: 'Replace outdated/duplicate records (old_id, or old_ids to merge; pass kind when merging/converting across knowledge kinds) with one corrected record; old ones stay, marked superseded. Fields as amem_remember.',
    inputSchema: { type: 'object', properties: { old_id: str, old_ids: strs, kind: { type: 'string', enum: DATA_KINDS }, title: str, body: str, ...bare, force: { type: 'boolean' } }, required: ['title', 'body'] },
  },
  {
    name: 'amem_consolidate',
    description: 'When the brief says 记忆待整合: returns new records with likely duplicates (across kinds), long preferences, expired/stale facts, journal pileup and promotion candidates. Merge real duplicates with amem_supersede old_ids, shorten long preferences, link related ones, check expired/stale; then call with done=true.',
    inputSchema: { type: 'object', properties: { done: { type: 'boolean' } } },
  },
  {
    name: 'amem_journal_add',
    description: 'Project journal entry when a result affects later work, the user decides something (incl. scope or permission limits), or work is handed over; not for one-off tasks. Title one sentence; body ≤5 lines 做了/决定/下一步/证据; no commit hashes or sync/commit logs. Further progress on the same task: pass supersedes or reuse topic_key instead of adding a parallel entry.',
    inputSchema: { type: 'object', properties: { project: { ...str, description: "the task's actual project (brief header id is the default; a superseding entry keeps the old entry's project)" }, title: str, body: str, supersedes: { ...strs, description: 'journal ids this entry replaces' }, topic_key: str }, required: ['project', 'title', 'body'] },
  },
  {
    name: 'amem_journal_show',
    description: 'Journal entries, newest first, with author; around = date or journal id to see that point. Without project: latest across projects. Use it first when asked to continue another agent\'s or earlier work.',
    inputSchema: { type: 'object', properties: { project: str, limit: { type: 'integer' }, around: str } },
  },
];

// read-only tools never prompt; writes are additive (nothing is deleted), so not destructive (a destructive hint makes Codex ask even with approve mode)
// these hosts get the brief from a session-start hook, so the tool would only cost context
const HOOKED = new Set(['claude', 'codex', 'agy', 'pi']);
const READ_ONLY = new Set(['amem_brief', 'amem_search', 'amem_get', 'amem_journal_show']);
for (const t of TOOLS as { name: string; annotations?: object }[])
  t.annotations = { readOnlyHint: READ_ONLY.has(t.name), destructiveHint: false };

const independentToolsFor = (agent: string) =>
  HOOKED.has(agent) ? INDEPENDENT_TOOLS : new Set([...INDEPENDENT_TOOLS, 'amem_brief']);

type Args = Record<string, unknown>;
const s = (a: Args, k: string) => (typeof a[k] === 'string' ? (a[k] as string) : undefined);
/** Tolerant list parser: accepts string[] or a comma-separated string ("a, b" / "a，b") that models sometimes emit. */
const arr = (a: Args, k: string): string[] | undefined => {
  const v = a[k];
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean);
  if (typeof v === 'string') {
    const parts = v.split(/[,，]/).map((x) => x.trim()).filter(Boolean);
    return parts.length ? parts : undefined;
  }
  return undefined;
};
const bool = (a: Args, k: string): boolean | undefined => {
  const v = a[k];
  if (typeof v === 'boolean') return v;
  if (v === 'true') return true;
  if (v === 'false') return false;
  return undefined;
};
const need = (a: Args, k: string) => s(a, k) ?? fail(`missing ${k}`);
function fail(msg: string): never {
  throw new AmemError('invalid', msg);
}
function posLimit(raw: unknown, def: number): number {
  if (raw === undefined) return def;
  const n = typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) fail(`limit must be a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

function fields(a: Args) {
  return {
    scope: s(a, 'scope') as Patch['scope'],
    projects: arr(a, 'projects'),
    platforms: arr(a, 'platforms'),
    confidence: s(a, 'confidence') as Patch['confidence'],
    verified_at: s(a, 'verified_at'),
    valid_until: a.valid_until === null || a.valid_until === '' ? null : s(a, 'valid_until'),
    topic_key: a.topic_key === null || a.topic_key === '' ? null : s(a, 'topic_key'),
    related: arr(a, 'related'),
    evidence: arr(a, 'evidence'),
    tags: arr(a, 'tags'),
  };
}

const PROJECT_INSTRUCTION_FILES = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'];

/** Check if a project's local root on this host has repo instruction files (AGENTS.md / CLAUDE.md) for long-term repo conventions. */
function projectFilesNote(cfg: Config, r: MemRecord, all: MemRecord[]): string | undefined {
  if (r.meta.kind !== 'decision' || r.meta.scope !== 'project' || !r.meta.projects?.length) return undefined;
  const pid = r.meta.projects[0];
  const card = all.find((c) => c.meta.kind === 'project' && c.meta.status === 'active' && !c.meta.private && (c.meta.projects?.[0] ?? c.meta.id.slice(4)) === pid);
  const rawPaths = (card?.meta.paths as Record<string, string | string[]> | undefined)?.[cfg.host];
  if (!rawPaths) return undefined;
  const found: string[] = [];
  for (const raw of ([] as string[]).concat(rawPaths)) {
    const root = path.resolve(expandHome(raw));
    for (const f of PROJECT_INSTRUCTION_FILES) {
      if (existsSync(path.join(root, f)) && !found.includes(f)) found.push(f);
    }
    if (found.length) break;
  }
  return found.length ? `project ${pid} has ${found.join(', ')}: consider moving lasting repo conventions there` : undefined;
}

// The server's own cwd is wherever the host spawned it, not the agent's workspace: projects come from the caller.
const projectIds = (all: MemRecord[]) => all.filter((r) => r.meta.kind === 'project' && r.meta.status === 'active' && !r.meta.private).map((r) => r.meta.projects?.[0] ?? r.meta.id.slice(4));

/** Independent mode (see independentAt): background kinds only, nothing that carries earlier conclusions, no writes. */
export interface CallMode { independent?: boolean }

export async function callTool(cfg: Config, name: string, a: Args, mode: CallMode = {}): Promise<unknown> {
  if (mode.independent) {
    if (!independentToolsFor(cfg.agent).has(name)) fail('independent mode: only amem_search and amem_get (background facts, decisions, preferences); report conclusions instead of writing');
    if (name === 'amem_search') a = { ...a, kinds: backgroundKinds(arr(a, 'kinds')), expand: false };
  }
  switch (name) {
    case 'amem_brief':
      return (await brief(cfg, { agent: cfg.agent, cwd: need(a, 'cwd'), independent: mode.independent === true })).text;
    case 'amem_search': {
      const kinds = arr(a, 'kinds') as Kind[] | undefined;
      const projectId = s(a, 'project');
      const all = await scanAll(cfg, { readOnlyCache: mode.independent === true });
      const hits = await search(cfg, { text: need(a, 'query'), kinds, projectId, limit: posLimit(a.limit, 8), expand: bool(a, 'expand') === true }, all);
      if (!mode.independent) {
        await recordStat(cfg.cache, { searches: 1, ...(hits.length > 0 && { found: 1, recalled: hits.length }) }, cfg.timezone);
      }
      if (hits.length) return hits;
      const scopeHints = [projectId ? `project=${projectId}` : '', kinds?.length ? `kinds=${kinds.join(',')}` : '', mode.independent ? 'independent' : ''].filter(Boolean);
      return `(no hits${scopeHints.length ? `; looked in: ${scopeHints.join(', ')}` : ''}) rephrase with the task's own words or module/tool names, or drop the kinds filter`;
    }
    case 'amem_get': {
      const many = !!arr(a, 'ids')?.length;
      const ids = [...new Set([...(s(a, 'id') ? [s(a, 'id')!] : []), ...(arr(a, 'ids') ?? [])])];
      if (!ids.length) fail('pass id or ids');
      if (ids.length > 10) fail('at most 10 ids per call');
      const g = mode.independent ? null : buildGraph(await scanAll(cfg), today(cfg.timezone));
      let indGraph: ReturnType<typeof buildGraph> | null = null;
      const hitIds: string[] = [];
      const one = async (id: string) => {
        let r: MemRecord | undefined = g?.get(id);
        if (!r) {
          try {
            r = await get(cfg, id);
          } catch (e) {
            if (e instanceof AmemError && e.code === 'not_found') return { id, error: 'not_found' };
            throw e;
          }
        }
        if (mode.independent) {
          try {
            let isBg: ((target: string) => boolean) | undefined;
            if (r.body.includes('[[')) {
              indGraph ??= buildGraph(await scanAll(cfg, { readOnlyCache: true }));
              const graph = indGraph;
              isBg = (target) => {
                const resolved = graph.resolve(target);
                return resolved ? BACKGROUND_KINDS.includes(resolved.meta.kind) : !/(^|\/)journal\/|^(les|jnl|prj)_/.test(target);
              };
            }
            r = backgroundView(r, isBg);
          } catch (e) {
            return { id, error: (e as Error).message };
          }
        }
        if (r.meta.private) return { meta: { id: r.meta.id, title: r.meta.title, private: true } };
        hitIds.push(r.meta.id);
        return g ? { ...r, links: g.links(r) } : r;
      };
      const out = await Promise.all(ids.map(one));
      if (!mode.independent && hitIds.length) await reinforceIds(cfg.cache, hitIds, cfg.timezone);
      return many ? out : out[0];
    }
    case 'amem_remember': {
      const kind = need(a, 'kind');
      if (!DATA_KINDS.includes(kind)) fail(`kind must be one of ${DATA_KINDS.join('|')} (journal: amem_journal_add)`);
      const r = await remember(cfg, { kind: kind as Kind, title: need(a, 'title'), body: need(a, 'body'), ...fields(a), scope: undefined, supersedes: arr(a, 'supersedes'), force: bool(a, 'force') === true });
      const all = await scanAll(cfg);
      const selfText = `${r.meta.title}\n${r.body}`;
      const near = await search(cfg, { text: selfText, kinds: DATA_KINDS as Kind[], projectId: r.meta.projects?.[0], limit: 6 }, all);
      const linked = new Set([r.meta.id, ...(r.meta.supersedes ?? []), ...(arr(a, 'related') ?? [])]);
      const byId = new Map(all.map((x) => [x.meta.id, x]));
      const neighbors = near
        .filter((h) => !linked.has(h.id))
        .slice(0, 3)
        .map((h) => {
          const rec = byId.get(h.id);
          const otherText = rec ? `${rec.meta.title}\n${rec.body}` : h.title;
          const conflict = hasPolarityConflict(selfText, otherText) && similarity(selfText, otherText) >= 0.35;
          return { id: h.id, kind: h.kind, title: h.title, ...(conflict && { possible_conflict: true as const }) };
        });
      const note = projectFilesNote(cfg, r, all);
      return { id: r.meta.id, status: r.meta.status, path: r.path, neighbors, ...(note && { project_files_note: note }) };
    }
    case 'amem_update': {
      const patch: Patch = Object.fromEntries(Object.entries({ title: s(a, 'title'), body: s(a, 'body'), ...fields(a) }).filter(([, v]) => v !== undefined));
      const r = await update(cfg, need(a, 'id'), patch);
      return { id: r.meta.id, status: r.meta.status };
    }
    case 'amem_supersede': {
      const ids = [...new Set([...(s(a, 'old_id') ? [s(a, 'old_id')!] : []), ...(arr(a, 'old_ids') ?? [])])];
      const kind = s(a, 'kind');
      if (kind && !DATA_KINDS.includes(kind)) fail(`kind must be one of ${DATA_KINDS.join('|')}`);
      const r = await supersede(cfg, ids, {
        ...fields(a),
        kind: kind as Kind | undefined,
        title: need(a, 'title'),
        body: need(a, 'body'),
        force: bool(a, 'force') === true,
      });
      return { id: r.meta.id, status: r.meta.status, supersedes: r.meta.supersedes };
    }
    case 'amem_consolidate':
      if (bool(a, 'done') !== true) return consolidationPlan(cfg);
      await maintain(cfg); // archivable records keep consolidation due; without a background provider nothing else clears them
      return { consolidated_at: await markConsolidated(cfg) };
    case 'amem_journal_add': {
      const all = await scanAll(cfg);
      const rawProject = need(a, 'project');
      const resolved = resolveCanonicalProject(rawProject, all);
      const project = resolved.id;
      const sup = arr(a, 'supersedes');
      const since7d = Date.now() - 7 * 86_400_000;
      const r = await addJournal(cfg, project, need(a, 'title'), need(a, 'body'), sup, s(a, 'topic_key'));
      const recentSame = r.meta.supersedes?.length
        ? []
        : (await journalEntries(cfg, project, all))
            .filter((x) => (Date.parse(x.meta.created) || 0) >= since7d)
            .slice(0, 3)
            .map((x) => ({ id: x.meta.id, title: x.meta.title }));
      const known = projectIds(all);
      return {
        id: r.meta.id,
        project,
        ...(resolved.canonicalizedFrom && { resolved_from: resolved.canonicalizedFrom }),
        ...(r.meta.supersedes && { supersedes: r.meta.supersedes }),
        ...(recentSame.length && { recent_same_project: recentSame }),
        ...(!resolved.card && { note: `new project ${project}: card created; existing projects: ${known.join(', ')}. If it is one of them, use that id from now on` }),
      };
    }
    case 'amem_journal_show': {
      const n = posLimit(a.limit, 5);
      const rawProj = s(a, 'project');
      const allRecs = await scanAll(cfg);
      const project = rawProj ? resolveCanonicalProject(rawProj, allRecs).id : undefined;
      const all = await journalEntries(cfg, project, allRecs);
      const at = s(a, 'around');
      if (!at) return renderJournal(all.slice(0, n), !project) || '(no entries)';
      // newest first: the point is that entry, or the newest one on or before the date
      let i: number;
      if (at.startsWith('jnl_')) {
        i = all.findIndex((r) => r.meta.id === at);
        if (i < 0) throw new AmemError('not_found', `no journal ${at}${project ? ` in ${project}` : ''}`);
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(at)) {
        i = all.findIndex((r) => r.meta.created.slice(0, 10) <= at);
        if (i < 0) i = all.length - 1;
      } else fail('around: YYYY-MM-DD or a journal id');
      const start = Math.max(0, Math.min(i - Math.floor(n / 2), all.length - n));
      return renderJournal(all.slice(start, start + n), !project) || '(no entries)';
    }
    default:
      fail(`unknown tool ${name}`);
  }
}

/** vault paths are long and agents address records by id */
const dropPath = (k: string, v: unknown) => (k === 'path' && typeof v === 'string' && v.endsWith('.md') ? undefined : v);
/** compact JSON for tool results (MCP and the Pi adapter) */
export const toText = (out: unknown) => (typeof out === 'string' ? out : JSON.stringify(out, dropPath));

type Msg = { jsonrpc: '2.0'; id?: number | string; method?: string; params?: Args };

// a broken config must surface as a tool error, never as a dead server
const agentOf = (cfg: () => Config) => {
  try {
    return cfg().agent;
  } catch {
    return '';
  }
};

export async function handle(cfg: () => Config, m: Msg, mode: CallMode = {}): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return reply({
        protocolVersion: (m.params?.protocolVersion as string) ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'amem', version: VERSION },
        instructions:
          'Shared cross-agent memory. Call amem_search before debugging, changing conventions, on unfamiliar modules/errors, or when earlier work is mentioned; save reusable lessons/decisions/facts/preferences with amem_remember and project milestones with amem_journal_add.',
      });
    case 'ping':
      return reply({});
    case 'tools/list': {
      const agent = agentOf(cfg);
      const allowed = mode.independent ? independentToolsFor(agent) : null;
      return reply({ tools: allowed ? TOOLS.filter((t) => allowed.has(t.name)) : HOOKED.has(agent) ? TOOLS.filter((t) => t.name !== 'amem_brief') : TOOLS });
    }
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      try {
        const out = await callTool(cfg(), name, (m.params?.arguments as Args) ?? {}, mode);
        return reply({ content: [{ type: 'text', text: toText(out) }] });
      } catch (e) {
        const err = e instanceof AmemError ? { code: e.code, message: e.message, ...(e.details as object) } : { code: 'error', message: (e as Error).message };
        return reply({ content: [{ type: 'text', text: JSON.stringify(err) }], isError: true });
      }
    }
    default:
      if (m.id === undefined) return null; // notifications
      return { jsonrpc: '2.0', id: m.id, error: { code: -32601, message: `method not found: ${m.method}` } };
  }
}

// realpath: npm bin links point here through a symlink or .cmd shim
const isMain = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false; // imported by a host (e.g. the Pi extension) whose argv[1] is not a file
  }
})();
if (isMain) {
  const agentArg = process.argv.indexOf('--agent');
  const agent = agentArg > 0 ? process.argv[agentArg + 1] : undefined;
  let cached: Config | undefined;
  // config is loaded lazily so a broken config surfaces as a tool error, not a dead server
  const cfg = () => (cached ??= loadConfig({ agent }));
  // honor AMEM_INDEPENDENT env or marker in server cwd; either can only narrow access
  const mode: CallMode = { independent: independentAt(process.cwd(), process.env) };
  createInterface({ input: process.stdin }).on('line', async (line) => {
    if (!line.trim()) return;
    let m: Msg;
    try {
      m = JSON.parse(line);
    } catch {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } }) + '\n');
      return;
    }
    let r: object | null;
    try {
      r = await handle(cfg, m, mode);
    } catch (e) {
      r = m.id === undefined ? null : { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: (e as Error).message } };
    }
    if (r) process.stdout.write(JSON.stringify(r) + '\n');
  });
}
