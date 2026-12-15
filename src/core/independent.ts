import { existsSync } from 'node:fs';
import path from 'node:path';
import { linkTarget } from './links.js';
import type { Kind, MemRecord } from './model.js';
import { real } from './project.js';
import { AmemError } from './records.js';

/** Marker for workers that must reach their own conclusions: memory gives background (facts, decisions, preferences), never earlier results. */
export const INDEPENDENT_MARKER = '.amem-independent';
export const BACKGROUND_KINDS: Kind[] = ['fact', 'decision', 'preference'];
/** what an independent caller may run: reads of background, nothing that writes or lists journal */
export const INDEPENDENT_TOOLS = new Set(['amem_search', 'amem_get']);

const isTruthyEnv = (v?: string) => v === '1' || v?.toLowerCase() === 'true';

/** True when AMEM_INDEPENDENT is set, or cwd/an ancestor holds the marker along either the literal path or its symlink target. */
export function independentAt(cwd: string, env: Record<string, string | undefined> = process.env): boolean {
  if (isTruthyEnv(env.AMEM_INDEPENDENT)) return true;
  const up = (start: string) => {
    for (let d = start; ; d = path.dirname(d)) {
      if (existsSync(path.join(d, INDEPENDENT_MARKER))) return true;
      if (path.dirname(d) === d) return false;
    }
  };
  return up(path.resolve(cwd)) || up(real(cwd));
}

/** The kinds an independent search may use: the asked ones narrowed to background, or all background. */
export function backgroundKinds(asked?: string[]): Kind[] {
  const k = asked?.length ? BACKGROUND_KINDS.filter((b) => asked.includes(b)) : BACKGROUND_KINDS;
  if (!k.length) throw new AmemError('invalid', 'independent mode: kinds limited to fact, decision, preference');
  return k;
}

const CODE_OR_WIKI = /((?:```|~~~)[\s\S]*?\1|`[^`\n]*`)|\[\[([^\]\n]+)\]\]/g;

/**
 * A record as an independent caller may see it: background kinds only, without `related` links, and with any
 * prose wikilink pointing to non-background records redacted so slugs cannot leak lessons or journals.
 */
export function backgroundView(r: MemRecord, isBackgroundTarget?: (target: string) => boolean): MemRecord {
  if (!BACKGROUND_KINDS.includes(r.meta.kind)) throw new AmemError('invalid', `independent mode: ${r.meta.kind} records are not readable (background is fact, decision, preference)`);
  const { related: _, ...meta } = r.meta;
  const body = r.body.includes('[[')
    ? r.body.replace(CODE_OR_WIKI, (full, code: string | undefined, inner: string | undefined) => {
        if (code !== undefined) return full;
        const target = linkTarget(inner ?? '');
        const keep = isBackgroundTarget ? isBackgroundTarget(target) : !/(^|\/)journal\/|^(les|jnl|prj)_/.test(target);
        return keep ? full : '[redacted-link]';
      })
    : r.body;
  return { ...r, meta, body };
}
