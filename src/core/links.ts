import path from 'node:path';
import { isExpired, today, type MemRecord } from './model.js';

/**
 * Record graph. Edges are Obsidian wikilinks (frontmatter `related` and `[[...]]` in bodies) plus the supersedes chain,
 * so the vault graph view and agents see the same links. A target resolves by id, vault path, unique file stem, then title;
 * same-title records (a superseded one and its replacement) resolve to the live one.
 */
export interface Edge { id: string; title: string; kind: MemRecord['meta']['kind']; status: string; via: 'related' | 'link' | 'project' | 'supersedes' | 'superseded_by' }
export interface Links { related: Edge[]; backlinks: Edge[]; supersedes: Edge[]; superseded_by: Edge[] }

export const stem = (rel: string) => path.posix.basename(rel, '.md');
const WIKI = /\[\[([^\]\n]+)\]\]/g;
/** `[[target|alias]]` / `[[target#heading]]` → target */
export const linkTarget = (s: string) => s.replace(/^\[\[|\]\]$/g, '').split(/[|#]/)[0].trim().replace(/\.md$/, '');

export function wikilinks(r: MemRecord): { target: string; via: 'related' | 'link' }[] {
  const out: { target: string; via: 'related' | 'link' }[] = (r.meta.related ?? []).map((x) => ({ target: linkTarget(x), via: 'related' }));
  // Obsidian does not link inside code, and docs quote `[[...]]` as syntax
  const prose = r.body.replace(/(```|~~~)[\s\S]*?\1|`[^`\n]*`/g, '');
  for (const m of prose.matchAll(WIKI)) out.push({ target: linkTarget(m[1]), via: 'link' });
  return out;
}

export function buildGraph(all: MemRecord[], day = today()) {
  const RANK: Record<string, number> = { active: 0, proposed: 1, superseded: 2, archived: 3 };
  const live = [...all].sort((a, b) => (RANK[a.meta.status] ?? 9) - (RANK[b.meta.status] ?? 9));
  const byId = new Map(all.map((r) => [r.meta.id, r]));
  const byRel = new Map(all.map((r) => [r.path.replace(/^_archive\//, '').replace(/\.md$/, ''), r]));
  const byStem = new Map<string, MemRecord | null>(); // null = ambiguous (every project card is project.md)
  const byTitle = new Map<string, MemRecord>();
  for (const r of live) {
    const k = stem(r.path);
    if (!byStem.has(k)) byStem.set(k, r);
    else if (byStem.get(k)?.meta.id !== r.meta.id) byStem.set(k, null);
    if (!byTitle.has(r.meta.title)) byTitle.set(r.meta.title, r);
  }
  const resolve = (target: string) => {
    const t = linkTarget(target);
    return byId.get(t) ?? byRel.get(t) ?? byStem.get(t) ?? byTitle.get(t);
  };
  const edge = (r: MemRecord, via: Edge['via']): Edge => ({ id: r.meta.id, title: r.meta.title, kind: r.meta.kind, status: r.meta.status, via });
  // Keep resolve/get literal for lint and history. Only the live view follows replacement chains.
  const visible = (r: MemRecord) => r.meta.status === 'active' && !r.meta.private && !isExpired(r.meta, day);
  function current(r?: MemRecord): MemRecord | undefined {
    const seen = new Set<string>();
    while (r?.meta.status === 'superseded' && r.meta.superseded_by && !r.meta.private) {
      if (seen.has(r.meta.id)) return;
      seen.add(r.meta.id);
      r = byId.get(r.meta.superseded_by);
    }
    return r && visible(r) ? r : undefined;
  }
  const forward = new Map<string, Map<string, Edge>>();
  const back = new Map<string, Map<string, Edge>>();
  function add(from: MemRecord, to: MemRecord | undefined, via: Edge['via']) {
    if (!to || from === to) return;
    const f = from.meta.id, t = to.meta.id;
    if (!forward.has(f)) forward.set(f, new Map());
    if (forward.get(f)!.has(t)) return;
    forward.get(f)!.set(t, edge(to, via));
    if (!back.has(t)) back.set(t, new Map());
    back.get(t)!.set(f, edge(from, via));
  }
  for (const r of all) {
    if (!visible(r)) continue;
    for (const l of wikilinks(r)) add(r, current(resolve(l.target)), l.via);
    // Project membership is a virtual edge, not an all-to-all link between every pair of members.
    for (const p of r.meta.projects ?? []) add(r, current(byId.get(`prj_${p}`)), 'project');
  }
  const ids = (xs: (string | null | undefined)[], via: Edge['via']) => xs.flatMap((x) => {
    const r = x && byId.get(x);
    return r && !r.meta.private ? [edge(r, via)] : [];
  });
  return {
    resolve,
    get: (id: string) => byId.get(id),
    neighbors(id: string): Edge[] {
      const both = [...(forward.get(id)?.values() ?? []), ...(back.get(id)?.values() ?? [])];
      return [...new Map(both.filter((e) => e.via !== 'project').map((e) => [e.id, e])).values()];
    },
    links(r: MemRecord): Links {
      return {
        related: [...(forward.get(r.meta.id)?.values() ?? [])],
        // a project card's members are its journal/records listing, not links worth returning (dozens per card)
        backlinks: [...(back.get(r.meta.id)?.values() ?? [])].filter((e) => e.via !== 'project'),
        supersedes: ids(r.meta.supersedes ?? [], 'supersedes'),
        superseded_by: ids([r.meta.superseded_by], 'superseded_by'),
      };
    },
  };
}
