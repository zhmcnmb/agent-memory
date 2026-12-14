import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { tzSuffix, type Kind, type MemRecord } from './model.js';
import { redact } from './redact.js';
import { findDuplicates, remember } from './records.js';
import { normalize as normalizeNl, parse, scanAll } from './vault.js';

/**
 * One-shot importers for the agents' native memories. Items land active (no human review; consolidation folds duplicates);
 * bodies are redacted (never rejected) and near-duplicates across sources are listed in `import.similar`.
 * Idempotent: each item carries a content hash and is skipped on re-import.
 */
export interface Item {
  kind: Kind; title: string; body: string; source: string; verified_at?: string; tags?: string[];
  projects?: string[]; evidence?: string[]; applies_to?: string; reuse_rule?: string; created?: string;
}
export interface ImportReport { imported: number; skipped: number; items: { title: string; kind: Kind; id?: string; similar?: string[] }[] }

const hashOf = (s: string) => createHash('sha256').update(s.trim()).digest('hex').slice(0, 16);
const today = () => new Date().toISOString().slice(0, 10);

/** First clause of a long bullet, for a title. */
export function clause(s: string, max = 60): string {
  const t = s.replace(/^[-*]\s+/, '').replace(/[*`]/g, '').trim();
  const cut = t.search(/[；。;]|：(?=\S)|: /);
  const c = (cut >= 2 ? t.slice(0, cut) : t).trim();
  return c.length > max ? c.slice(0, max - 1) + '…' : c;
}

export async function importItems(cfg: Config, items: Item[], { dryRun = false, status = 'active' as 'active' | 'proposed' } = {}): Promise<ImportReport> {
  const seen = new Set((await scanAll(cfg)).map((r) => (r.meta.import as { hash?: string } | undefined)?.hash).filter(Boolean));
  const rep: ImportReport = { imported: 0, skipped: 0, items: [] };
  for (const it of items) {
    const hash = hashOf(`${it.source}\n${it.title}\n${it.body}`);
    if (seen.has(hash)) {
      rep.skipped++;
      continue;
    }
    const body = redact(it.body.trim()) || '-';
    const title = redact(it.title);
    const draft = { kind: it.kind, title, supersedes: [] as string[] };
    const similar = (await findDuplicates(cfg, draft as never, body)).map((d) => d.id);
    if (dryRun) {
      rep.items.push({ title, kind: it.kind, similar });
      rep.imported++;
      continue;
    }
    const r = await remember(cfg, {
      kind: it.kind,
      title,
      body,
      status,
      confidence: it.kind === 'lesson' || it.kind === 'fact' ? 'inferred' : undefined,
      verified_at: it.kind === 'fact' ? (it.verified_at ?? today()) : undefined,
      tags: it.tags,
      ...(it.projects?.length && { scope: 'project' as const, projects: it.projects }),
      evidence: it.evidence,
      applies_to: it.applies_to,
      reuse_rule: it.reuse_rule,
      created: it.created,
      extra: { import: { source: it.source, hash, ...(similar.length && { similar }) } },
    });
    seen.add(hash);
    rep.items.push({ title, kind: it.kind, id: r.meta.id, ...(similar.length && { similar }) });
    rep.imported++;
  }
  return rep;
}

/** Claude Code auto-memory: one file per fact with `name/description/metadata.type`. `only` maps file stem -> kind override or null. */
export async function claudeItems(dir: string, only: Map<string, Kind | null>): Promise<Item[]> {
  const out: Item[] = [];
  for (const [stem, override] of only) {
    const { meta, body } = parse(await fs.readFile(path.join(dir, `${stem}.md`), 'utf8'));
    const m = meta as { name?: string; description?: string; type?: string; metadata?: { type?: string; modified?: string } };
    const type = m.metadata?.type ?? m.type;
    const kind: Kind = override ?? (type === 'reference' ? 'fact' : type === 'project' ? 'lesson' : 'preference');
    out.push({ kind, title: clause(m.description ?? m.name ?? stem, 80), body, source: `claude:${stem}`, verified_at: m.metadata?.modified?.slice(0, 10) });
  }
  return out;
}

const PI_KIND: Record<string, Kind> = { preference: 'preference', decision: 'decision', current: 'fact', env: 'fact' };

/** pi-memory MEMORY.md: `## heading #tag` sections of one-line bullets. */
export function piItems(text: string): Item[] {
  const verified = /last updated: (\d{4}-\d{2}-\d{2})/.exec(text)?.[1];
  const out: Item[] = [];
  let kind: Kind | null = null;
  let section = '';
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const h = /^##\s+(.+?)\s+#(\w+)\s*$/.exec(line);
    if (h) {
      section = h[1];
      kind = PI_KIND[h[2]] ?? null;
      continue;
    }
    if (kind && line.startsWith('- ')) out.push({ kind, title: clause(line), body: line.slice(2), source: `pi:${section}`, verified_at: verified, tags: [section] });
  }
  return out;
}

/** Codex memory_summary.md: bullets of `## User preferences` (preference) and `## General Tips` (lesson); skips bullets that summarize an ad-hoc note. */
export function codexSummaryItems(text: string): Item[] {
  const out: Item[] = [];
  let kind: Kind | null = null;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (line.startsWith('## ')) {
      kind = line === '## User preferences' ? 'preference' : line === '## General Tips' ? 'lesson' : null;
      continue;
    }
    if (kind && line.startsWith('- ') && !line.includes('[ad-hoc note]')) out.push({ kind, title: clause(line), body: line.slice(2), source: 'codex:memory_summary' });
  }
  return out;
}

/** Codex extensions/ad_hoc/notes: one `# title` + bullets per file. */
export async function codexNoteItems(dir: string, { skip = [] as string[], facts = [] as string[] } = {}): Promise<Item[]> {
  const out: Item[] = [];
  for (const f of (await fs.readdir(dir)).filter((f) => f.endsWith('.md')).sort()) {
    if (skip.some((s) => f.includes(s))) continue;
    const text = (await fs.readFile(path.join(dir, f), 'utf8')).replace(/^﻿/, '').replace(/\r\n?/g, '\n');
    const heading = /^#\s+(.+)$/m.exec(text)?.[1];
    const body = text.replace(/^#\s+.+\n+/, '').trim();
    const title = (heading ?? clause(body.split('\n')[0], 80)).replace(/^User preferences?:\s*/i, '');
    out.push({ kind: facts.some((s) => f.includes(s)) ? 'fact' : 'preference', title: clause(title, 80), body, source: `codex:note:${f.replace(/\.md$/, '')}` });
  }
  return out;
}

/** Optional `[pattern, projectId]` rules for matching Codex task-group headers to project ids. */
export type ProjectMatcher = [RegExp, string];

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Build project matchers from active project cards (project id + aliases) so imports need no hardcoded names. */
export function projectMatchersFromCards(records: MemRecord[]): ProjectMatcher[] {
  const out: ProjectMatcher[] = [];
  for (const r of records) {
    if (r.meta.kind !== 'project' || r.meta.status !== 'active') continue;
    const pid = r.meta.projects?.[0] ?? r.meta.id.slice(4);
    const terms = [pid, ...((r.meta.aliases as string[] | undefined) ?? [])]
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    if (!terms.length) continue;
    const parts = [...new Set(terms)].map((t) => (/^[A-Za-z0-9_-]+$/.test(t) ? `(?<![A-Za-z0-9_])${escapeRegExp(t)}(?![A-Za-z0-9_])` : escapeRegExp(t)));
    out.push([new RegExp(parts.join('|'), 'i'), pid]);
  }
  return out;
}

/** Codex MEMORY.md: `# Task Group:` blocks with tasks, rollout summaries and preference/knowledge/failure sections -> one lesson each. */
export function codexMemoryItems(text: string, projectMatchers: ProjectMatcher[] = []): Item[] {
  const out: Item[] = [];
  for (const block of normalizeNl(text).split(/^(?=# Task Group: )/m).filter((b) => b.startsWith('# Task Group: '))) {
    const name = block.slice('# Task Group: '.length, block.indexOf('\n')).trim();
    const field = (k: string) => block.match(new RegExp(`^${k}: (.+)$`, 'm'))?.[1].trim();
    const tasks = [...block.matchAll(/^## (Task \d+: .+)$/gm)].map((m) => `- ${m[1]}`);
    const rollouts = [...block.matchAll(/^- (rollout_summaries\/[^\s]+\.md)/gm)].map((m) => `codex:${m[1]}`);
    const dates = rollouts.map((r) => r.match(/(\d{4}-\d{2}-\d{2})T/)?.[1]).filter(Boolean).sort() as string[];
    const sections = block.slice(block.search(/^## (User preferences|Reusable knowledge|Failures)/m)).trim();
    const head = (field('scope') ?? name).replace(/\s+/g, ' ');
    const projects = [...new Set(projectMatchers.filter(([re]) => re.test(`${name}\n${field('applies_to') ?? ''}`)).map(([, p]) => p))];
    const reuse = field('applies_to')?.match(/reuse_rule=(.+)$/)?.[1];
    out.push({
      kind: 'lesson',
      title: clause(name, 80),
      body: `${head}\n\n**任务：**\n${tasks.join('\n')}\n\n${sections}`,
      source: `codex-memory:${name}`,
      projects,
      evidence: rollouts,
      applies_to: field('applies_to')?.replace(/; ?reuse_rule=.+$/, ''),
      reuse_rule: reuse,
      created: dates.length ? `${dates[dates.length - 1]}T12:00:00${tzSuffix()}` : undefined,
    });
  }
  return out;
}

