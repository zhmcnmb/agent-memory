#!/usr/bin/env node
/**
 * amem-mcp: minimal stdio MCP server (JSON-RPC 2.0, newline-delimited). Tools only.
 * approve / archive / import are deliberately absent: those are human or batch operations (architecture 7.3, 11).
 */
import { realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { brief } from '../core/brief.js';
import { consolidationPlan, markConsolidated } from '../core/consolidate.js';
import { loadConfig, type Config } from '../core/config.js';
import { addJournal, journalEntries, renderJournal } from '../core/journal.js';
import type { Kind } from '../core/model.js';
import { resolveProject } from '../core/project.js';
import { AmemError, get, remember, update, type Patch } from '../core/records.js';
import { search } from '../core/search.js';
import { buildGraph } from '../core/links.js';
import { scanAll } from '../core/vault.js';
import type { MemRecord } from '../core/model.js';

const VERSION = '0.0.1';
const str = { type: 'string' } as const;
const strs = { type: 'array', items: { type: 'string' } } as const;
const DATA_KINDS = ['preference', 'lesson', 'decision', 'fact'];

// Tool schemas sit in every session's context: keep descriptions short; field docs live once, in amem_remember.
const recordFields = {
  scope: { type: 'string', enum: ['global', 'project', 'platform'] },
  projects: strs,
  platforms: { ...strs, description: 'windows, linux, python…' },
  confidence: { type: 'string', enum: ['verified', 'inferred'] },
  verified_at: { ...str, description: 'YYYY-MM-DD, required for fact' },
  valid_until: { type: ['string', 'null'], description: 'YYYY-MM-DD last valid day, only if it surely expires; null clears' },
  related: { ...strs, description: 'ids of records that belong with this one' },
  evidence: { ...strs, description: 'file:line, URL, report path' },
  tags: strs,
};
// same names without the docs
const KEEP_DOC = new Set(['related', 'verified_at', 'valid_until']);
const bare = Object.fromEntries(
  Object.entries(recordFields).map(([k, v]) => [k, KEEP_DOC.has(k) ? v : 'enum' in v ? { type: v.type, enum: v.enum } : { type: v.type, ...('items' in v && { items: v.items }) }]),
);
const KIND_ENUM = { type: 'array', items: { type: 'string', enum: [...DATA_KINDS, 'journal'] } };

export const TOOLS = [
  { name: 'amem_brief', description: 'Session context for a project (hosts with a start hook already have it).', inputSchema: { type: 'object', properties: { cwd: str } } },
  {
    name: 'amem_search',
    description: 'Search shared memory (zh/en) before debugging, changing conventions, on unfamiliar errors, or when the user mentions earlier work.',
    inputSchema: { type: 'object', properties: { query: str, kinds: KIND_ENUM, project: str, limit: { type: 'integer' }, expand: { type: 'boolean', description: 'add records linked to the top 3' } }, required: ['query'] },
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
    description: 'Replace outdated/duplicate records (old_id, or old_ids of one kind to merge) with one corrected record; old ones stay, marked superseded. Fields as amem_remember.',
    inputSchema: { type: 'object', properties: { old_id: str, old_ids: strs, title: str, body: str, ...bare }, required: ['title', 'body'] },
  },
  {
    name: 'amem_consolidate',
    description: 'When the brief says 记忆待整合: returns new records with likely duplicates, long preferences, expired and stale facts. Merge real duplicates with amem_supersede old_ids, shorten long preferences, link related ones, check expired/stale; then call with done=true.',
    inputSchema: { type: 'object', properties: { done: { type: 'boolean' } } },
  },
  {
    name: 'amem_journal_add',
    description: 'Project journal entry after a task, conclusion or user decision. Body ≤5 lines: 做了/决定/下一步/证据.',
    inputSchema: { type: 'object', properties: { project: str, title: str, body: str }, required: ['title', 'body'] },
  },
  {
    name: 'amem_journal_show',
    description: 'Journal entries, newest first; around = date or journal id to see that point.',
    inputSchema: { type: 'object', properties: { project: str, limit: { type: 'integer' }, around: str } },
  },
];

// read-only tools never prompt; writes are additive (nothing is deleted), so not destructive (a destructive hint makes Codex ask even with approve mode)
// these hosts get the brief from a session-start hook, so the tool would only cost context
const HOOKED = new Set(['claude', 'codex', 'agy', 'pi']);
const READ_ONLY = new Set(['amem_brief', 'amem_search', 'amem_get', 'amem_journal_show']);
for (const t of TOOLS as { name: string; annotations?: object }[])
  t.annotations = { readOnlyHint: READ_ONLY.has(t.name), destructiveHint: false };

type Args = Record<string, unknown>;
const s = (a: Args, k: string) => (typeof a[k] === 'string' ? (a[k] as string) : undefined);
const arr = (a: Args, k: string) => (Array.isArray(a[k]) ? (a[k] as string[]).filter((x) => typeof x === 'string') : undefined);
const need = (a: Args, k: string) => s(a, k) ?? fail(`missing ${k}`);
function fail(msg: string): never {
  throw new AmemError('invalid', msg);
}

function fields(a: Args) {
  return {
    scope: s(a, 'scope') as Patch['scope'],
    projects: arr(a, 'projects'),
    platforms: arr(a, 'platforms'),
    confidence: s(a, 'confidence') as Patch['confidence'],
    verified_at: s(a, 'verified_at'),
    valid_until: a.valid_until === null || a.valid_until === '' ? null : s(a, 'valid_until'),
    related: arr(a, 'related'),
    evidence: arr(a, 'evidence'),
    tags: arr(a, 'tags'),
  };
}

async function currentProject(cfg: Config, a: Args): Promise<string> {
  return s(a, 'project') ?? (await resolveProject(cfg, process.cwd())).projectId ?? fail('no project: pass project');
}

export async function callTool(cfg: Config, name: string, a: Args): Promise<unknown> {
  switch (name) {
    case 'amem_brief':
      return (await brief(cfg, { agent: cfg.agent, cwd: s(a, 'cwd') ?? process.cwd() })).text;
    case 'amem_search': {
      const projectId = s(a, 'project') ?? (await resolveProject(cfg, process.cwd())).projectId;
      return search(cfg, { text: need(a, 'query'), kinds: arr(a, 'kinds') as Kind[] | undefined, projectId, limit: typeof a.limit === 'number' ? a.limit : 8, expand: a.expand === true });
    }
    case 'amem_get': {
      const many = !!arr(a, 'ids')?.length;
      const ids = [...new Set([...(s(a, 'id') ? [s(a, 'id')!] : []), ...(arr(a, 'ids') ?? [])])];
      if (!ids.length) fail('pass id or ids');
      if (ids.length > 10) fail('at most 10 ids per call');
      const g = buildGraph(await scanAll(cfg));
      const one = async (id: string) => {
        let r: MemRecord;
        try {
          r = await get(cfg, id);
        } catch (e) {
          if (e instanceof AmemError && e.code === 'not_found') return { id, error: 'not_found' };
          throw e;
        }
        if (r.meta.private) return { meta: { id: r.meta.id, title: r.meta.title, private: true } };
        return { ...r, links: g.links(g.get(r.meta.id) ?? r) };
      };
      const out = await Promise.all(ids.map(one));
      return many ? out : out[0];
    }
    case 'amem_remember': {
      const kind = need(a, 'kind');
      if (!DATA_KINDS.includes(kind)) fail(`kind must be one of ${DATA_KINDS.join('|')} (journal: amem_journal_add)`);
      const r = await remember(cfg, { kind: kind as Kind, title: need(a, 'title'), body: need(a, 'body'), ...fields(a), supersedes: arr(a, 'supersedes'), force: a.force === true });
      const near = await search(cfg, { text: `${r.meta.title}\n${r.body}`, kinds: DATA_KINDS as Kind[], limit: 6 });
      const linked = new Set([r.meta.id, ...(r.meta.supersedes ?? []), ...(arr(a, 'related') ?? [])]);
      return { id: r.meta.id, status: r.meta.status, path: r.path, neighbors: near.filter((h) => !linked.has(h.id)).slice(0, 3).map((h) => ({ id: h.id, title: h.title })) };
    }
    case 'amem_update': {
      const patch: Patch = Object.fromEntries(Object.entries({ title: s(a, 'title'), body: s(a, 'body'), ...fields(a) }).filter(([, v]) => v !== undefined));
      const r = await update(cfg, need(a, 'id'), patch);
      return { id: r.meta.id, status: r.meta.status };
    }
    case 'amem_supersede': {
      const ids = [...new Set([...(s(a, 'old_id') ? [s(a, 'old_id')!] : []), ...(arr(a, 'old_ids') ?? [])])];
      if (!ids.length) fail('pass old_id or old_ids');
      const olds = await Promise.all(ids.map((id) => get(cfg, id)));
      const old = olds[0];
      if (olds.some((o) => o.meta.kind !== old.meta.kind)) fail('old_ids must all be the same kind');
      const f = fields(a);
      // a merge keeps every source's reach; an agents restriction survives only if all sources had one
      const union = (k: 'projects' | 'platforms' | 'agents') => {
        const u = [...new Set(olds.flatMap((o) => o.meta[k] ?? []))];
        return u.length ? u : undefined;
      };
      const scope = f.scope ?? (olds.some((o) => o.meta.scope === 'global') ? 'global' : old.meta.scope);
      const r = await remember(cfg, {
        ...f,
        kind: old.meta.kind,
        title: need(a, 'title'),
        body: need(a, 'body'),
        scope,
        projects: f.projects ?? union('projects'),
        platforms: f.platforms ?? union('platforms'),
        agents: (olds.every((o) => o.meta.agents?.length) ? union('agents') : undefined),
        hosts: scope === 'host' ? old.meta.hosts : undefined,
        supersedes: olds.map((o) => o.meta.id),
      });
      return { id: r.meta.id, status: r.meta.status, supersedes: olds.map((o) => o.meta.id) };
    }
    case 'amem_consolidate':
      return a.done === true ? { consolidated_at: await markConsolidated(cfg) } : consolidationPlan(cfg);
    case 'amem_journal_add': {
      const r = await addJournal(cfg, await currentProject(cfg, a), need(a, 'title'), need(a, 'body'));
      return { id: r.meta.id, project: r.meta.projects?.[0] };
    }
    case 'amem_journal_show': {
      const n = typeof a.limit === 'number' ? a.limit : 5;
      const all = await journalEntries(cfg, await currentProject(cfg, a));
      const at = s(a, 'around');
      if (!at) return renderJournal(all.slice(0, n)) || '(no entries)';
      // newest first: the point is that entry, or the newest one on or before the date
      let i: number;
      if (at.startsWith('jnl_')) {
        i = all.findIndex((r) => r.meta.id === at);
        if (i < 0) throw new AmemError('not_found', `no journal ${at} in this project`);
      } else if (/^\d{4}-\d{2}-\d{2}$/.test(at)) {
        i = all.findIndex((r) => r.meta.created.slice(0, 10) <= at);
        if (i < 0) i = all.length - 1;
      } else fail('around: YYYY-MM-DD or a journal id');
      const start = Math.max(0, Math.min(i - Math.floor(n / 2), all.length - n));
      return renderJournal(all.slice(start, start + n)) || '(no entries)';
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

export async function handle(cfg: () => Config, m: Msg): Promise<object | null> {
  const reply = (result: unknown) => ({ jsonrpc: '2.0', id: m.id, result });
  switch (m.method) {
    case 'initialize':
      return reply({ protocolVersion: (m.params?.protocolVersion as string) ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'amem', version: VERSION } });
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: HOOKED.has(agentOf(cfg)) ? TOOLS.filter((t) => t.name !== 'amem_brief') : TOOLS });
    case 'tools/call': {
      const name = String(m.params?.name ?? '');
      try {
        const out = await callTool(cfg(), name, (m.params?.arguments as Args) ?? {});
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
      r = await handle(cfg, m);
    } catch (e) {
      r = m.id === undefined ? null : { jsonrpc: '2.0', id: m.id, error: { code: -32603, message: (e as Error).message } };
    }
    if (r) process.stdout.write(JSON.stringify(r) + '\n');
  });
}
