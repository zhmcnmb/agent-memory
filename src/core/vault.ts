import { randomBytes } from 'node:crypto';
import { promises as fs, realpathSync } from 'node:fs';
import path from 'node:path';
import { Document, isMap, parseDocument } from 'yaml';
import type { Config } from './config.js';
import type { Meta, MemRecord } from './model.js';

const FM = /^---\n([\s\S]*?)\n---\n?/;

export interface Parsed {
  meta: Record<string, unknown>;
  body: string;
  /** kept so that unknown keys, key order and comments survive a rewrite (invariant 9) */
  doc: Document;
}

export function normalize(text: string): string {
  return text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
}

export function parseJson<T = unknown>(text: string): T {
  return JSON.parse(text.replace(/^\uFEFF/, '')) as T;
}

export function parse(text: string): Parsed {
  const t = normalize(text);
  const m = FM.exec(t);
  if (!m) return { meta: {}, body: t, doc: new Document({}) };
  const doc = parseDocument(m[1]);
  if (doc.errors.length) throw new Error(`frontmatter: ${doc.errors[0].message}`);
  const meta = doc.toJS() ?? {};
  if (typeof meta !== 'object' || Array.isArray(meta)) throw new Error('frontmatter is not a mapping');
  return { meta, body: t.slice(m[0].length), doc };
}

/** Serialize meta + body. With `doc`, only changed keys are touched; keys absent from `meta` are kept. */
export function serialize(meta: Record<string, unknown>, body: string, doc?: Document): string {
  const d = doc && isMap(doc.contents) ? doc : new Document({});
  for (const [k, v] of Object.entries(meta)) {
    if (v === undefined) continue;
    const cur = d.get(k, false);
    const curJs = cur && typeof cur === 'object' && 'toJSON' in cur ? (cur as { toJSON(): unknown }).toJSON() : cur;
    if (JSON.stringify(curJs) !== JSON.stringify(v)) d.set(k, d.createNode(v, { flow: Array.isArray(v) || isPlainObject(v) }));
  }
  const yaml = d.toString({ lineWidth: 0 }).replace(/\n+$/, '');
  const b = normalize(body).replace(/^\n+/, '');
  return `---\n${yaml}\n---\n${b.endsWith('\n') || b === '' ? b : b + '\n'}`;
}

function isPlainObject(v: unknown): boolean {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** Resolve a vault-relative path; rejects `..` escapes and symlinked parents or targets (invariant: I/O stays in the vault). */
export function resolveInVault(vault: string, rel: string): string {
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error(`path escapes vault: ${rel}`);
  const root = realpathSync(vault);
  const abs = path.join(root, rel);
  const assertInside = (p: string) => {
    const r = path.relative(root, realpathSync(p));
    if (r.startsWith('..') || path.isAbsolute(r)) throw new Error(`path escapes vault via link: ${rel}`);
  };
  let dir = path.dirname(abs);
  // walk up to the first existing ancestor and check that its real path is inside the vault
  for (;;) {
    try {
      assertInside(dir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      dir = path.dirname(dir);
    }
  }
  // also verify the target itself when it exists (catches file-level symlinks pointing outside the vault)
  try {
    assertInside(abs);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  return abs;
}

const RETRY = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** Write via temp file + rename; retries the transient Windows errors raised by AV, indexers and sync tools. */
export async function atomicWrite(abs: string, content: string | Buffer, { exclusive = false } = {}): Promise<void> {
  await fs.mkdir(path.dirname(abs), { recursive: true });
  const tmp = path.join(path.dirname(abs), `.amem-${randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', flag: 'wx' });
    for (let i = 0; ; i++) {
      try {
        if (exclusive) await fs.link(tmp, abs).then(() => fs.unlink(tmp));
        else await fs.rename(tmp, abs);
        return;
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code ?? '';
        if (!RETRY.has(code) || i >= 8) throw e;
        await new Promise((r) => setTimeout(r, 25 * 2 ** i));
      }
    }
  } finally {
    await fs.rm(tmp, { force: true });
  }
}

export async function readRecord(vault: string, rel: string): Promise<MemRecord & { doc: Document }> {
  const text = await fs.readFile(resolveInVault(vault, rel), 'utf8');
  const { meta, body, doc } = parse(text);
  return { meta: meta as Meta, body, doc, path: rel.replaceAll('\\', '/') };
}

const SKIP_DIRS = new Set(['.obsidian', '.git', '.trash', '_views', '_eval']);

/** All record files (vault-relative, forward slashes). `_archive` only when asked. */
export async function listFiles(vault: string, { archive = false } = {}): Promise<string[]> {
  const out: string[] = [];
  async function walk(rel: string): Promise<void> {
    for (const ent of await fs.readdir(path.join(vault, rel), { withFileTypes: true })) {
      const r = rel ? `${rel}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        if (SKIP_DIRS.has(ent.name) || (!archive && r === '_archive') || r === 'rules' || r === 'skills') continue;
        await walk(r);
      } else if (ent.isFile() && ent.name.endsWith('.md') && !ent.name.startsWith('.') && r.includes('/')) out.push(r);
    }
  }
  await walk('');
  return out.sort();
}

interface ScanCacheEntry {
  size: number;
  mtimeNs: string;
  ino: string;
  rec: MemRecord | null;
}

interface ScanCacheFile {
  version: 1;
  vault: string;
  entries: Record<string, ScanCacheEntry>;
}

const vaultIdentity = (vault: string) => {
  try {
    return realpathSync(vault);
  } catch {
    return path.resolve(vault);
  }
};

async function readScanCache(cacheDir: string | undefined, vaultId: string): Promise<Record<string, ScanCacheEntry> | null> {
  if (!cacheDir) return null;
  try {
    const j = parseJson<Partial<ScanCacheFile>>(await fs.readFile(path.join(cacheDir, 'scan-cache.json'), 'utf8'));
    if (j?.version === 1 && j.vault === vaultId && j.entries && typeof j.entries === 'object' && !Array.isArray(j.entries)) {
      return j.entries;
    }
  } catch {
    // cache is strictly optional: missing or corrupt simply rebuilds from Markdown files
  }
  return null;
}

/**
 * Read every record in the vault.
 * When `cfg.cache` is set, uses `<cache>/scan-cache.json` keyed by `(size, mtimeNs, ino)` so unchanged
 * Markdown files are not re-read or re-parsed on every brief/search. Deleting or corrupting the cache
 * never changes results; files modified within the last 50 ms are always re-parsed to prevent in-place
 * same-tick test/editor races.
 */
export async function scanAll(
  cfg: Pick<Config, 'vault'> & { cache?: string },
  { readOnlyCache = false } = {},
): Promise<MemRecord[]> {
  const files = await listFiles(cfg.vault);
  const vaultId = vaultIdentity(cfg.vault);
  const cached = await readScanCache(cfg.cache, vaultId);
  const nowMs = Date.now();
  let dirty = !cached;
  const nextEntries: Record<string, ScanCacheEntry> = {};

  const parsed = await Promise.all(
    files.map(async (rel): Promise<MemRecord | null> => {
      const abs = path.join(cfg.vault, rel);
      let st;
      try {
        st = await fs.stat(abs, { bigint: true });
      } catch {
        return null;
      }
      const size = Number(st.size);
      const mtimeNs = st.mtimeNs.toString();
      const ino = st.ino.toString();
      const mtimeMs = Number(st.mtimeNs / 1_000_000n);
      const hit = cached?.[rel];
      if (hit && hit.size === size && hit.mtimeNs === mtimeNs && hit.ino === ino && nowMs - mtimeMs >= 50) {
        nextEntries[rel] = hit;
        return hit.rec;
      }
      dirty = true;
      let rec: MemRecord | null = null;
      try {
        const { meta, body } = parse(await fs.readFile(abs, 'utf8'));
        if (meta.amv === 1 && meta.id) rec = { meta: meta as Meta, body, path: rel };
      } catch {
        // a hand-broken file must not take down brief; lint reports it
      }
      nextEntries[rel] = { size, mtimeNs, ino, rec };
      return rec;
    }),
  );

  if (!dirty && cached && Object.keys(cached).length !== files.length) dirty = true;
  if (dirty && cfg.cache && !readOnlyCache) {
    try {
      const payload: ScanCacheFile = { version: 1, vault: vaultId, entries: nextEntries };
      await atomicWrite(path.join(cfg.cache, 'scan-cache.json'), JSON.stringify(payload));
    } catch {
      // fail-open: sandboxed hooks (e.g. Codex) may not be able to write to cache
    }
  }
  return parsed.filter((r): r is MemRecord => r !== null);
}
