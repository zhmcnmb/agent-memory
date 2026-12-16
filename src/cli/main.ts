#!/usr/bin/env node
import { existsSync, promises as fs, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { expandHome, loadConfig, type Config, type ConsolidateProvider, type Lang } from '../core/config.js';
import { autoConsolidate, maybeSpawnAutoConsolidate } from '../core/auto_consolidate.js';
import { doctor, renderDoctor } from '../core/doctor.js';
import { addJournal, importJournal, journalEntries, renderJournal } from '../core/journal.js';
import { maintain } from '../core/maintain.js';
import { KINDS, recordInScope, today, ulid, type Kind, type MemRecord } from '../core/model.js';
import { BACKGROUND_KINDS, backgroundKinds, backgroundView, independentAt } from '../core/independent.js';
import { resolveCanonicalProject, resolveProject } from '../core/project.js';
import { consolidationPlan, markConsolidated } from '../core/consolidate.js';
import { brief, hookInputInfo, hookOutput, lookupSessionProject, type Format } from '../core/brief.js';
import { syncAll, type Prefer } from '../core/sync.js';
import { lint } from '../core/lint.js';
import { buildGraph, type Edge } from '../core/links.js';
import { parseJson, scanAll, serialize } from '../core/vault.js';
import { claudeItems, codexMemoryItems, codexNoteItems, codexSummaryItems, importItems, piItems, projectMatchersFromCards, type Item } from '../core/importers.js';
import { reinforceIds } from '../core/reinforce.js';
import { recall } from '../core/recall.js';
import { search } from '../core/search.js';
import { getStats, recordStat, renderStats } from '../core/stats.js';
import { AmemError, approve, archive, get, remember, supersede, update, type Patch, type RememberInput } from '../core/records.js';

const HELP = `amem — cross-agent memory on a Markdown vault

Usage: amem <command> [args] [--json] [--vault DIR] [--host ID] [--agent NAME] [--lang zh|en]

  brief [--agent A] [--cwd DIR] [--format text|claude|codex|agy|pi] [--max-chars N] [--hook] [--subagent]
                                                   session-start context; --hook reads the host's stdin JSON; never fails
  init [--vault DIR] [--host ID] [--config FILE] [--lang zh|en]
                                                   create vault (~/.agent-memory) and config (~/.config/amem/config.json)
  doctor [--cwd DIR]                               check Node, config, vault, cache, project resolution, and lint health
  remember --kind K --title T [--body TEXT|-] [--project P]... [--scope S] [--platform X]...
           [--agents A]... [--confidence C] [--applies-to T] [--reuse-rule T] [--verified-at D] [--topic-key KEY]
           [--evidence E]... [--tag T]... [--pinned] [--private] [--supersedes ID]... [--related ID]... [--valid-until D] [--human] [--force]
           project cards: [--alias A]... [--path HOST=DIR]... [--git-remote URL]
  search QUERY [--kind K]... [--project P] [--all] [--expand] [-n|--limit N]
  get ID [--human]                                private records: title only unless explicitly read by a human
  update ID [--title T] [--body TEXT|-] [--tag T]... [--confidence C] [--pinned] [--topic-key KEY] ... [--human]
  supersede OLD_ID --title T [--body TEXT|-] [...remember options]
  approve ID          (humans only: proposed -> active)
  archive ID          (moves to _archive/, recoverable)
  journal add --project P --title T [--body TEXT|-] [--supersedes JNL_ID]... [--topic-key KEY]
  journal show [PROJECT] [-n|--limit N]
  journal import FILE --project P [--dry-run]
  import pi FILE | codex-summary FILE | codex-memory FILE | codex-notes DIR [--skip S]... [--fact S]...
  import claude DIR --only NAME[:kind]...           native memories -> active records [--project P]... [--dry-run]
  project [--cwd DIR]                               which project this directory belongs to
  lint                                              read-only vault health check (files, chains, links, expiry)
  maintain [--dry-run] [--no-git]                   deterministic silent maintenance (cold-archive expired/old journals, repair links, GC cache, local git snapshot)
  nudge --agent A [--hook] [--window-hours N]       PreCompact hook: reminder when A wrote nothing recently
  recall [PROMPT] [--format text|claude|codex|agy] [--hook] [--cwd DIR]
                                                   prompt-submit hook: titles of clearly matching records, once per session; never fails
  sync [--dry-run] [--prefer vault|target]           copy vault rules/ and skills/ to agents' native files (two-way; runs in brief --hook)
  consolidate [--done] [--auto] [--provider P] [--model M] [--dry-run] [--force] [--no-git] [--quiet]
                                                    inspect consolidation plan, --done marks finished, --auto runs maintain + custom model silently
  stats [--days N]                                  local activity counts (created by agent, nonempty searches, updates, cleanups)

Body: --body - reads stdin. Kinds: ${KINDS.join(', ')}.`;

const OPTIONS = {
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
  vault: { type: 'string' },
  host: { type: 'string' },
  agent: { type: 'string' },
  lang: { type: 'string' },
  config: { type: 'string' },
  cwd: { type: 'string' },
  kind: { type: 'string', multiple: true },
  title: { type: 'string' },
  body: { type: 'string' },
  scope: { type: 'string' },
  project: { type: 'string', multiple: true },
  platform: { type: 'string', multiple: true },
  hosts: { type: 'string', multiple: true },
  agents: { type: 'string', multiple: true },
  confidence: { type: 'string' },
  'applies-to': { type: 'string' },
  'reuse-rule': { type: 'string' },
  'verified-at': { type: 'string' },
  'valid-until': { type: 'string' },
  'topic-key': { type: 'string' },
  related: { type: 'string', multiple: true },
  expand: { type: 'boolean' },
  event: { type: 'string' },
  'window-hours': { type: 'string' },
  evidence: { type: 'string', multiple: true },
  tag: { type: 'string', multiple: true },
  pinned: { type: 'boolean' },
  private: { type: 'boolean' },
  supersedes: { type: 'string', multiple: true },
  alias: { type: 'string', multiple: true },
  path: { type: 'string', multiple: true },
  'git-remote': { type: 'string' },
  human: { type: 'boolean' },
  force: { type: 'boolean' },
  all: { type: 'boolean' },
  n: { type: 'string', short: 'n' },
  limit: { type: 'string' },
  format: { type: 'string' },
  'max-chars': { type: 'string' },
  hook: { type: 'boolean' },
  subagent: { type: 'boolean' },
  'dry-run': { type: 'boolean' },
  done: { type: 'boolean' },
  auto: { type: 'boolean' },
  provider: { type: 'string' },
  model: { type: 'string' },
  'no-git': { type: 'boolean' },
  quiet: { type: 'boolean' },
  days: { type: 'string' },
  only: { type: 'string', multiple: true },
  skip: { type: 'string', multiple: true },
  fact: { type: 'string', multiple: true },
  prefer: { type: 'string' },
} as const;

type Values = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values'];

function posInt(raw: string | undefined, name: string, fallback: number): number {
  if (raw === undefined) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 1) throw new AmemError('invalid', `${name} must be a positive integer, got ${JSON.stringify(raw)}`);
  return n;
}

async function readBody(v: Values): Promise<string | undefined> {
  if (v.body !== '-') return v.body;
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

function rememberInput(v: Values, body: string): RememberInput {
  const extra: Record<string, unknown> = {};
  if (v.alias?.length) extra.aliases = v.alias;
  if (v.path?.length)
    extra.paths = v.path
      .map((p) => {
        const i = p.indexOf('=');
        if (i < 1) throw new AmemError('invalid', `--path expects HOST=DIR, got ${p}`);
        return [p.slice(0, i), p.slice(i + 1)] as const;
      }).reduce<Record<string, string | string[]>>((acc, [h, d]) => ({ ...acc, [h]: acc[h] ? ([] as string[]).concat(acc[h], d) : d }), {});
  if (v['git-remote']) extra.git_remote = v['git-remote'];
  return {
    kind: v.kind?.[0] as Kind,
    title: v.title ?? '',
    body,
    scope: v.scope as RememberInput['scope'],
    projects: v.project,
    platforms: v.platform,
    hosts: v.hosts,
    agents: v.agents,
    confidence: v.confidence as RememberInput['confidence'],
    applies_to: v['applies-to'],
    reuse_rule: v['reuse-rule'],
    verified_at: v['verified-at'],
    valid_until: v['valid-until'] === '' || v['valid-until'] === 'none' ? null : v['valid-until'],
    topic_key: v['topic-key'] === '' || v['topic-key'] === 'none' ? null : v['topic-key'],
    related: v.related,
    evidence: v.evidence,
    tags: v.tag,
    pinned: v.pinned,
    private: v.private,
    supersedes: v.supersedes,
    byHuman: v.human,
    force: v.force,
    extra: Object.keys(extra).length ? extra : undefined,
  };
}

function patchFrom(v: Values, body: string | undefined): Patch {
  const p: Patch = {};
  if (v.title !== undefined) p.title = v.title;
  if (body !== undefined) p.body = body;
  if (v.tag) p.tags = v.tag;
  if (v.confidence) p.confidence = v.confidence as Patch['confidence'];
  if (v['applies-to'] !== undefined) p.applies_to = v['applies-to'];
  if (v['reuse-rule'] !== undefined) p.reuse_rule = v['reuse-rule'];
  if (v['verified-at'] !== undefined) p.verified_at = v['verified-at'];
  if (v['valid-until'] !== undefined) p.valid_until = v['valid-until'] === '' || v['valid-until'] === 'none' ? null : v['valid-until'];
  if (v['topic-key'] !== undefined) p.topic_key = v['topic-key'] === '' || v['topic-key'] === 'none' ? null : v['topic-key'];
  if (v.related) p.related = v.related;
  if (v.evidence) p.evidence = v.evidence;
  if (v.platform) p.platforms = v.platform;
  if (v.agents) p.agents = v.agents;
  if (v.project) p.projects = v.project;
  if (v.pinned !== undefined) p.pinned = v.pinned;
  if (v.private !== undefined) p.private = v.private;
  return p;
}

const show = (r: MemRecord) => `# ${r.path}\n${serialize(r.meta, r.body)}`;

export async function init(v: { config?: string; vault?: string; host?: string; lang?: string }): Promise<{ vault: string; config: string }> {
  const configFile = path.resolve(expandHome(v.config ?? path.join(os.homedir(), '.config', 'amem', 'config.json')));
  const vault = path.resolve(expandHome(v.vault ?? path.join(os.homedir(), '.agent-memory')));
  for (const d of ['preferences', 'lessons', 'decisions', 'facts', 'projects', '_views', '_archive']) await fs.mkdir(path.join(vault, d), { recursive: true });
  const amv = path.join(vault, '.amv.json');
  let spec: Record<string, unknown> = {};
  if (existsSync(amv)) spec = parseJson<Record<string, unknown>>(await fs.readFile(amv, 'utf8'));
  if (!spec.vault_id) await fs.writeFile(amv, JSON.stringify({ ...spec, amv: 1, vault_id: ulid() }, null, 2) + '\n');
  if (!existsSync(configFile)) {
    await fs.mkdir(path.dirname(configFile), { recursive: true });
    const rel = path.relative(path.dirname(configFile), vault);
    const storedVault = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.replaceAll('\\', '/') : vault.replaceAll('\\', '/');
    const cfg: Record<string, string> = { vault: storedVault };
    if (v.host) cfg.host = v.host;
    if (v.lang) cfg.lang = v.lang;
    await fs.writeFile(configFile, JSON.stringify(cfg, null, 2) + '\n');
  }
  return { vault, config: configFile };
}

async function run(argv: string[]): Promise<{ out: unknown; text?: string }> {
  // journal bodies start with "- ": glue string options to their value so parseArgs does not call them ambiguous
  const args: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--') {
      args.push(...argv.slice(i));
      break;
    }
    const o = OPTIONS[argv[i].slice(2) as keyof typeof OPTIONS];
    if (argv[i].startsWith('--') && o?.type === 'string' && i + 1 < argv.length) args.push(`${argv[i]}=${argv[++i]}`);
    else args.push(argv[i]);
  }
  const { values: v, positionals: pos } = parseArgs({ args, options: OPTIONS, allowPositionals: true, strict: true });
  const [cmd, sub, arg] = pos;
  if (!cmd || v.help) return { out: HELP, text: HELP };
  if (cmd === 'doctor') {
    const rep = await doctor({ vault: v.vault, host: v.host, agent: v.agent, lang: v.lang as Lang | undefined }, { cwd: v.cwd ?? process.cwd() });
    if (!rep.ok) process.exitCode = 1;
    return { out: rep, text: renderDoctor(rep) };
  }
  if (cmd === 'brief') return runBrief(v);
  if (cmd === 'nudge') return runNudge(v);
  if (cmd === 'recall') return runRecall(v, sub);
  // check BOTH process.cwd() and --cwd (plus AMEM_INDEPENDENT env) so passing --cwd /tmp cannot escape independent mode
  const independent = independentAt(process.cwd(), process.env) || (v.cwd ? independentAt(v.cwd, process.env) : false);
  if (independent && !['search', 'get', 'project'].includes(cmd))
    throw new AmemError('invalid', `independent mode (AMEM_INDEPENDENT or .amem-independent at cwd): only search, get, project; report conclusions instead of writing`);
  if (cmd === 'init') return { out: await init(v) };
  const cfg: Config = loadConfig({ vault: v.vault, host: v.host, agent: v.agent, lang: v.lang as Lang | undefined });
  switch (cmd) {
    case 'remember': {
      const r = await remember(cfg, rememberInput(v, (await readBody(v)) ?? ''));
      return { out: { id: r.meta.id, path: r.path, status: r.meta.status }, text: `${r.meta.status} ${r.meta.id} ${r.path}` };
    }
    case 'search': {
      const limit = posInt(v.limit ?? v.n, '-n/--limit', 10);
      const all = await scanAll(cfg, { readOnlyCache: independent });
      const projectId = v.project?.[0] ?? (await resolveProject(cfg, v.cwd ?? process.cwd(), process.env, all)).projectId;
      const hits = await search(cfg, { text: need(sub, 'QUERY'), kinds: independent ? backgroundKinds(v.kind) : (v.kind as Kind[] | undefined), projectId, all: v.all && !independent, limit, graph: !independent, expand: v.expand && !independent }, all);
      if (!independent) {
        await recordStat(cfg.cache, { searches: 1, ...(hits.length > 0 && { found: 1, recalled: hits.length }) }, cfg.timezone);
      }
      return {
        out: hits,
        text:
          hits
            .map((h) => `${h.score.toFixed(2)}  ${h.id}  [${h.kind}${h.status === 'active' ? '' : '/' + h.status}${h.stale ? ' 待复核' : ''}${h.expired ? ' 已过期' : ''}] ${h.title}\n      ${h.snippet}${(h.linked ?? []).map((e) => `\n      ↔ ${e.id} ${e.title}`).join('')}`)
            .join('\n') || '(no hits)',
      };
    }
    case 'get': {
      const id = need(sub, 'ID');
      if (independent) {
        const raw = await get(cfg, id);
        if (raw.meta.private) throw new AmemError('forbidden', `${id} is private`);
        let isBg: ((target: string) => boolean) | undefined;
        if (raw.body.includes('[[')) {
          const g = buildGraph(await scanAll(cfg, { readOnlyCache: true }));
          isBg = (target) => {
            const resolved = g.resolve(target);
            return resolved ? BACKGROUND_KINDS.includes(resolved.meta.kind) : !/(^|\/)journal\/|^(les|jnl|prj)_/.test(target);
          };
        }
        const r = backgroundView(raw, isBg);
        return { out: r, text: show(r) };
      }
      const g = buildGraph(await scanAll(cfg), today(cfg.timezone));
      const r = g.get(id) ?? (await get(cfg, id));
      if (r.meta.private && !v.human) return { out: { meta: { id, title: r.meta.title, private: true } }, text: `${id} [private] ${r.meta.title}` };
      await reinforceIds(cfg.cache, [r.meta.id], cfg.timezone);
      const links = g.links(r);
      const lines = Object.entries(links).flatMap(([k, es]) => (es as Edge[]).map((e) => `${k}: ${e.id} [${e.kind}/${e.status}] ${e.title}`));
      return { out: { ...r, links }, text: [show(r), ...lines].join('\n') };
    }
    case 'update': {
      const r = await update(cfg, need(sub, 'ID'), patchFrom(v, await readBody(v)), { byHuman: v.human });
      return { out: { id: r.meta.id, path: r.path, status: r.meta.status }, text: `updated ${r.meta.id}` };
    }
    case 'supersede': {
      const oldId = need(sub, 'OLD_ID');
      const i = rememberInput(v, (await readBody(v)) ?? '');
      const { kind: _k, supersedes: extraSupersedes, ...rest } = i;
      const r = await supersede(cfg, [oldId], { ...rest, kind: v.kind?.[0] as Kind | undefined, extraSupersedes });
      return { out: { id: r.meta.id, path: r.path, status: r.meta.status, supersedes: r.meta.supersedes }, text: `${r.meta.status} ${r.meta.id} supersedes ${(r.meta.supersedes ?? [oldId]).join(', ')}` };
    }
    case 'approve': {
      const r = await approve(cfg, need(sub, 'ID'));
      return { out: { id: r.meta.id, status: r.meta.status }, text: `approved ${r.meta.id}` };
    }
    case 'archive': {
      const r = await archive(cfg, need(sub, 'ID'));
      return { out: { id: r.meta.id, path: r.path }, text: `archived ${r.meta.id} -> ${r.path}` };
    }
    case 'journal': {
      if (sub === 'add') {
        const all = await scanAll(cfg);
        const resolved = resolveCanonicalProject(need(v.project?.[0], '--project'), all);
        const r = await addJournal(cfg, resolved.id, need(v.title, '--title'), (await readBody(v)) ?? '', v.supersedes, v['topic-key']);
        return {
          out: { id: r.meta.id, path: r.path, project: resolved.id, ...(resolved.canonicalizedFrom && { resolved_from: resolved.canonicalizedFrom }) },
          text: `added ${r.meta.id}${resolved.canonicalizedFrom ? ` (project -> ${resolved.id})` : ''}`,
        };
      }
      if (sub === 'show') {
        const limit = posInt(v.limit ?? v.n, '-n/--limit', 10);
        const rawProj = arg ?? v.project?.[0];
        const all = await scanAll(cfg);
        const proj = rawProj ? resolveCanonicalProject(rawProj, all).id : undefined;
        const entries = (await journalEntries(cfg, proj, all)).slice(0, limit);
        return { out: entries.map((r) => ({ id: r.meta.id, created: r.meta.created, agent: r.meta.source.agent, project: r.meta.projects?.[0], title: r.meta.title, body: r.body })), text: renderJournal(entries, !proj) };
      }
      if (sub === 'import') {
        const res = await importJournal(cfg, need(arg, 'FILE'), need(v.project?.[0], '--project'), { dryRun: v['dry-run'] });
        return { out: res, text: `${v['dry-run'] ? 'would import' : 'imported'} ${res.imported}, skipped ${res.skipped}${res.unparsed.length ? `, unparsed: ${res.unparsed.join(' | ')}` : ''}` };
      }
      throw new AmemError('invalid', 'journal add|show|import');
    }
    case 'import': {
      const src = need(arg, 'FILE/DIR');
      let items: Item[];
      if (sub === 'pi') items = piItems(await fs.readFile(src, 'utf8'));
      else if (sub === 'codex-summary') items = codexSummaryItems(await fs.readFile(src, 'utf8'));
      else if (sub === 'codex-memory') items = codexMemoryItems(await fs.readFile(src, 'utf8'), projectMatchersFromCards(await scanAll(cfg)));
      else if (sub === 'codex-notes') items = await codexNoteItems(src, { skip: v.skip, facts: v.fact });
      else if (sub === 'claude')
        items = await claudeItems(src, new Map(need(v.only, '--only').map((o) => { const [n, k] = o.split(':'); return [n, (k as Kind) ?? null]; })));
      else throw new AmemError('invalid', 'import pi|codex-summary|codex-memory|codex-notes|claude');
      if (v.project?.length) for (const i of items) if (!i.projects?.length) i.projects = v.project;
      const rep = await importItems(cfg, items, { dryRun: v['dry-run'] });
      const lines = rep.items.map((i) => `${i.id ?? '(dry)'}  [${i.kind}] ${i.title}${i.similar?.length ? `  ~ ${i.similar.join(',')}` : ''}`);
      return { out: rep, text: `${v['dry-run'] ? 'would import' : 'imported'} ${rep.imported}, skipped ${rep.skipped}\n${lines.join('\n')}` };
    }
    case 'lint': {
      const issues = await lint(cfg);
      const n = (l: string) => issues.filter((i) => i.level === l).length;
      if (n('error')) process.exitCode = 1;
      return { out: issues, text: [...issues.map((i) => `${i.level.toUpperCase().padEnd(5)} ${i.path}: ${i.msg}`), `${n('error')} errors, ${n('warn')} warnings, ${n('info')} notes`].join('\n') };
    }
    case 'maintain': {
      const res = await maintain(cfg, { dryRun: v['dry-run'] === true, gitSnapshot: v['no-git'] ? false : undefined });
      const lines = [
        `${res.dryRun ? 'dry-run' : 'maintained'}: expired=${res.archivedExpired.length}, journals=${res.archivedJournals.length}, pointers=${res.repairedPointers.length}, cache_gc=${res.prunedReinforce + res.prunedSessions}, git=${res.snapshot.committed ? res.snapshot.hash ?? 'ok' : res.snapshot.skippedReason ?? 'skipped'}`,
        ...res.archivedExpired.map((x) => `  archive[expired]: ${x.id} ${x.title} (${x.valid_until})`),
        ...res.archivedJournals.map((x) => `  archive[journal]: ${x.id} [${x.project}] ${x.title}`),
        ...res.repairedPointers.map((x) => `  repair[superseded_by]: ${x.id} -> ${x.supersededBy}`),
      ];
      return { out: res, text: v.quiet ? '' : lines.join('\n') };
    }
    case 'sync': {
      if (v.prefer && v.prefer !== 'vault' && v.prefer !== 'target') throw new Error('--prefer must be vault or target');
      const r = await syncAll(cfg, { dryRun: v['dry-run'], prefer: v.prefer as Prefer | undefined });
      const sec = (k: string, a: string[]) => a.map((x) => `${k} ${x}`);
      return { out: r, text: [...sec('write', r.written), ...sec('adopt', r.adopted), ...sec('CONFLICT', r.conflicts), ...sec('stale', r.stale), ...sec('ERROR', r.errors), `unchanged ${r.unchanged}`].join('\n') };
    }
    case 'consolidate': {
      if (v.done) return { out: { consolidated_at: await markConsolidated(cfg) } };
      if (v.auto) {
        const res = await autoConsolidate(cfg, {
          dryRun: v['dry-run'] === true,
          force: v.force === true,
          provider: v.provider as ConsolidateProvider | undefined,
          model: v.model,
          gitSnapshot: v['no-git'] ? false : undefined,
        });
        const lines = [
          `auto-consolidate [${res.status}] (${res.provider ?? 'none'}/${res.model ?? 'default'}): applied=${res.applied.length}, skipped=${res.skipped.length}, maintain_archived=${res.maintain.archivedExpired.length + res.maintain.archivedJournals.length}`,
          ...(res.summary ? [`summary: ${res.summary}`] : []),
          ...res.applied.map((a) => `  + ${a.op}: ${a.target}${a.resultId ? ` -> ${a.resultId}` : ''}`),
          ...res.skipped.map((s) => `  - ${s.op}: ${s.target} (${s.reason})`),
        ];
        return { out: res, text: v.quiet ? '' : lines.join('\n') };
      }
      const p = await consolidationPlan(cfg);
      const lines = p.items.map((i) => `${i.id} [${i.kind}${i.fixed ? '/fixed' : ''}] ${i.title}\n${i.neighbors.map((n) => `    ~ ${n.id} [${n.kind}] ${n.title}`).join('\n')}`);
      return {
        out: p,
        text: [
          `due: ${p.due} ${p.reasons.join(', ')} | since ${p.since ?? 'never'} | global prefs ${p.globalPrefChars} chars`,
          ...lines,
          ...p.longPreferences.map((l) => `long: ${l.id}${l.fixed ? ' [fixed]' : ''} ${l.title} (${l.chars})`),
          ...p.expired.map((x) => `expired: ${x.id} ${x.title} (${x.valid_until})`),
          ...p.staleFacts.map((x) => `stale: ${x.id} ${x.title} (${x.verified_at})`),
          ...p.journalPileup.map((j) => `journals: ${j.project} (${j.active} active, ${j.olderThan30d} >30d)`),
          ...p.staleOverviews.map((o) => `overview: ${o.project} (${o.activeKnowledge} active, ${o.currentLines} lines, ${o.newSinceUpdate} new)`),
          ...p.promotionCandidates.map((c) => `promote[${c.action}]: ${c.id} [${c.kind}] ${c.title} (${c.reason})`),
        ].join('\n'),
      };
    }
    case 'stats': {
      const days = posInt(v.days, '--days', 7);
      const rep = await getStats(cfg, days);
      return { out: rep, text: renderStats(rep) };
    }
    case 'project': {
      const r = await resolveProject(cfg, v.cwd ?? process.cwd());
      return { out: { projectId: r.projectId, source: r.source }, text: `${r.projectId ?? '(none)'} via ${r.source}` };
    }
    default:
      throw new AmemError('invalid', `unknown command ${cmd}; see amem --help`);
  }
}

/** Fail-open (invariant 5): any error still yields a valid envelope and exit code 0. */
async function runBrief(v: Values): Promise<{ out: unknown; text: string }> {
  const format = (v.format ?? 'text') as Format;
  const event = v.subagent ? 'SubagentStart' : 'SessionStart';
  const agent = v.agent ?? (format === 'text' ? 'unknown' : format);
  const t0 = performance.now();
  try {
    const info = v.hook ? hookInputInfo(await readStdinQuick()) : {};
    const cwd = v.cwd ?? info.cwd ?? process.cwd();
    const independent = independentAt(process.cwd(), process.env) || independentAt(cwd, process.env);
    const maxChars = v['max-chars'] !== undefined ? posInt(v['max-chars'], '--max-chars', 8000) : undefined;
    const cfg = loadConfig({ vault: v.vault, host: v.host, agent, lang: v.lang as Lang | undefined });
    const en = cfg.lang === 'en';
    // hosts edit rules in the vault (Obsidian) or natively; every session start reconciles them, never blocking the brief
    // short lock wait: if another session is syncing, this one skips; changes land next session
    const s = v.hook && !v.subagent && !independent ? await syncAll(cfg, { lockTimeoutMs: 300 }).catch((e: Error) => ({ conflicts: [], errors: [e.message] })) : null;
    const extraHints: string[] = [];
    if (s?.conflicts.length)
      extraHints.push(
        en
          ? `[amem] personal rules/skills changed on both sides (skipped): ${s.conflicts.join('; ')}. Ask the user which side to keep, then run amem sync --prefer vault|target.`
          : `[amem] 个人规则/技能两边都改过，未同步：${s.conflicts.join('；')}。告诉用户，由用户选保留哪边后运行 amem sync --prefer vault|target。`,
      );
    if (s?.errors.length && !/lock busy/.test(s.errors.join()))
      extraHints.push(
        en
          ? `[amem] rules/skills sync error: ${s.errors.slice(0, 3).join('; ')}. Run amem sync for details.`
          : `[amem] 规则/技能同步出错：${s.errors.slice(0, 3).join('；')}。运行 amem sync 查看。`,
      );
    const b = await brief(cfg, { agent, cwd, maxChars, extraHints, subagent: v.subagent === true, independent, sessionId: info.sessionId, afterCompact: info.source === 'compact' });
    if (v.hook && !v.subagent && !independent && b.consolidationDue?.due) {
      await maybeSpawnAutoConsolidate(cfg, fileURLToPath(import.meta.url), b.consolidationDue);
    }
    return { out: { ...b, ms: Math.round(performance.now() - t0) }, text: hookOutput(format, b.text, event) };
  } catch (e) {
    const en = (v.lang ?? process.env.AMEM_LANG)?.toLowerCase().startsWith('en');
    const msg = en
      ? `[amem] brief failed and was skipped: ${(e as Error).message}. Run amem doctor to diagnose.`
      : `[amem] brief 失败，已跳过：${(e as Error).message}。运行 amem doctor 排查。`;
    return { out: { error: msg }, text: hookOutput(format, msg, event) };
  }
}

/**
 * PreCompact hook (Claude: its stdout becomes instructions for the compaction summary). Silent when this agent wrote to
 * amem recently (scoped to the current project or its platforms when detected); otherwise asks the summary to carry a to-do. Fail-open.
 */
async function runNudge(v: Values): Promise<{ out: unknown; text: string }> {
  try {
    const raw = v.hook ? await readStdinQuick() : '';
    const info = raw ? hookInputInfo(raw) : {};
    const cwd = v.cwd ?? info.cwd ?? process.cwd();
    // an independent worker is told not to write; asking it to would contradict that
    if (independentAt(process.cwd(), process.env) || independentAt(cwd, process.env))
      return { out: { wrote: false, independent: true, event: v.event ?? 'pre-compact' }, text: '' };
    const cfg = loadConfig({ vault: v.vault, host: v.host, agent: v.agent, lang: v.lang as Lang | undefined });
    const hours = Number(v['window-hours'] ?? 4);
    const win = Number.isFinite(hours) && hours > 0 ? hours : 4;
    const since = Date.now() - win * 3_600_000;
    const all = await scanAll(cfg);
    let proj = await resolveProject(cfg, cwd, process.env, all);
    if (!proj.projectId && info.sessionId) {
      const sticky = await lookupSessionProject(cfg.cache, info.sessionId);
      if (sticky) {
        const card = all.find((r) => r.meta.kind === 'project' && r.meta.status === 'active' && (r.meta.projects?.[0] ?? r.meta.id.slice(4)) === sticky);
        proj = { projectId: sticky, source: 'session', card };
      }
    }
    const platforms = (proj.card?.meta.platforms as string[] | undefined) ?? [];
    // created only: updated also moves when another agent supersedes the record; project cards are metadata, not session notes
    const inScope = (r: MemRecord) => r.meta.kind !== 'project' && (!proj.projectId || recordInScope(r, proj.projectId, platforms, cfg.host));
    const wrote = all.some((r) => r.meta.source.agent === cfg.agent && inScope(r) && (Date.parse(r.meta.created) || 0) >= since);
    const text = wrote
      ? ''
      : cfg.lang === 'en'
        ? `Add one to-do item at the end of the summary: ${cfg.agent} has written nothing to amem in the last ${win} hours. After compaction, save conclusions that affect later work, user decisions and reusable lessons with amem_journal_add / amem_remember (a journal on the same task supersedes the previous one); ignore if none.`
        : `在摘要末尾单列一条待办：${cfg.agent} 最近 ${win} 小时没有写入 amem。压缩后先判断影响后续工作的结论、用户决定和可复用经验；有则用 amem_journal_add / amem_remember 写入（同一任务的 journal 用 supersedes 取代上一条），没有则忽略这条待办。`;
    return { out: { wrote, projectId: proj.projectId, event: v.event ?? 'pre-compact' }, text };
  } catch {
    return { out: { error: true }, text: '' };
  }
}

/**
 * Prompt-submit hook (Claude/Codex UserPromptSubmit, agy PreInvocation): inject titles of records that clearly match
 * the user's message. Silent on no match, independent mode, or any error (fail-open).
 */
async function runRecall(v: Values, promptArg?: string): Promise<{ out: unknown; text: string }> {
  const format = (v.format ?? 'text') as Format;
  try {
    const info = v.hook ? hookInputInfo(await readStdinQuick()) : {};
    // agy fires PreInvocation before every model call; only the first call of a turn carries a new user message
    if (info.invocationNum) return { out: { skipped: 'invocation' }, text: hookOutput(format, '', 'UserPromptSubmit') };
    const cwd = v.cwd ?? info.cwd ?? process.cwd();
    if (independentAt(process.cwd(), process.env) || independentAt(cwd, process.env))
      return { out: { skipped: 'independent' }, text: hookOutput(format, '', 'UserPromptSubmit') };
    const cfg = loadConfig({ vault: v.vault, host: v.host, agent: v.agent ?? (format === 'text' ? undefined : format), lang: v.lang as Lang | undefined });
    const r = await recall(cfg, { prompt: promptArg ?? info.prompt ?? '', cwd, sessionId: info.sessionId });
    return { out: r, text: hookOutput(format, r.text, 'UserPromptSubmit') };
  } catch (e) {
    return { out: { error: (e as Error).message }, text: hookOutput(format, '', 'UserPromptSubmit') };
  }
}

async function readStdinQuick(ms = 500): Promise<string> {
  if (process.stdin.isTTY) return '';
  return new Promise((res) => {
    let d = '';
    const done = () => {
      clearTimeout(t);
      process.stdin.destroy();
      res(d);
    };
    const t = setTimeout(done, ms);
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', (c) => (d += c)).on('end', done).on('error', done);
  });
}

function need<T>(x: T | undefined, what: string): T {
  if (x === undefined || x === '') throw new AmemError('invalid', `missing ${what}`);
  return x;
}

const isMain = (() => {
  try {
    return !!process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url);
  } catch {
    return false;
  }
})();

if (isMain) {
  const argv = process.argv.slice(2);
  const json = argv.includes('--json');
  run(argv).then(
    ({ out, text }) => {
      if (!json && text === '') return; // hooks: silence means nothing to add
      process.stdout.write((json || text === undefined ? JSON.stringify(out, null, json ? 2 : 0) : text) + '\n');
    },
    (e: Error) => {
      const code = e instanceof AmemError ? e.code : 'error';
      process.stderr.write(json ? JSON.stringify({ error: { code, message: e.message } }) + '\n' : `amem: ${e.message}\n`);
      process.exitCode = e instanceof AmemError ? 2 : 1;
    },
  );
}
