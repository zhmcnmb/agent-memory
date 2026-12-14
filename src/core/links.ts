import path from 'node:path';
import type { MemRecord } from './model.js';

/**
 * Record graph. Edges are Obsidian wikilinks (frontmatter `related` and `[[...]]` in bodies) plus the supersedes chain,
 * so the vault graph view and agents see the same links. A target resolves by id, vault path, unique file stem, then title;
 * same-title records (a superseded one and its replacement) resolve to the live one.
 */
export interface Edge { id: string; title: string; kind: string; status: string; via: 'related' | 'link' | 'supersedes' | 'superseded_by' }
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

export function buildGraph(all: MemRecord[]) {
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
  const back = new Map<string, Map<string, Edge>>();
  for (const r of all)
    for (const l of wikilinks(r)) {
      const t = resolve(l.target);
      if (!t || t === r) continue;
      if (!back.has(t.meta.id)) back.set(t.meta.id, new Map());
      if (!back.get(t.meta.id)!.has(r.meta.id)) back.get(t.meta.id)!.set(r.meta.id, edge(r, l.via));
    }
  const ids = (xs: (string | null | undefined)[], via: Edge['via']) => xs.flatMap((x) => (x && byId.has(x) ? [edge(byId.get(x)!, via)] : []));
  return {
    resolve,
    get: (id: string) => byId.get(id),
    links(r: MemRecord): Links {
      const related = new Map<string, Edge>();
      for (const l of wikilinks(r)) {
        const t = resolve(l.target);
        if (t && t !== r && !related.has(t.meta.id)) related.set(t.meta.id, edge(t, l.via));
      }
      return {
        related: [...related.values()],
        backlinks: [...(back.get(r.meta.id)?.values() ?? [])],
        supersedes: ids(r.meta.supersedes ?? [], 'supersedes'),
        superseded_by: ids([r.meta.superseded_by], 'superseded_by'),
      };
    },
  };
}
