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

/** Resolve a vault-relative path; rejects `..` escapes and symlinked parents (invariant: writes stay in the vault). */
export function resolveInVault(vault: string, rel: string): string {
  if (path.isAbsolute(rel) || rel.split(/[\\/]/).includes('..')) throw new Error(`path escapes vault: ${rel}`);
  const root = realpathSync(vault);
  const abs = path.join(root, rel);
  let dir = path.dirname(abs);
  // walk up to the first existing ancestor and check that its real path is inside the vault
  for (;;) {
    try {
      const real = realpathSync(dir);
      const r = path.relative(root, real);
      if (r.startsWith('..') || path.isAbsolute(r)) throw new Error(`path escapes vault via link: ${rel}`);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
      dir = path.dirname(dir);
    }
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

const SKIP_DIRS = new Set(['.obsidian', '.git', '.trash', '_views']);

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

/** Read every record's frontmatter (no bodies kept). Used by journal/brief/project; cached by brief later. */
export async function scanAll(cfg: Pick<Config, 'vault'>): Promise<MemRecord[]> {
  const out: MemRecord[] = [];
  for (const rel of await listFiles(cfg.vault)) {
    try {
      const { meta, body } = parse(await fs.readFile(path.join(cfg.vault, rel), 'utf8'));
      if (meta.amv === 1 && meta.id) out.push({ meta: meta as Meta, body, path: rel });
    } catch {
      // a hand-broken file must not take down brief; lint reports it
    }
  }
  return out;
}
