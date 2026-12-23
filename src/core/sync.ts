import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { expandHome, type Config } from './config.js';
import { withLock } from './lock.js';
import { atomicWrite, normalize, parse, parseJson, serialize } from './vault.js';

/**
 * Personal rules (`rules/*.md`, frontmatter `targets: {<host>: <file>}`, body = file content) and personal skills
 * (`skills/<name>/**`, copied to `.amv.json` `skills_dir[<host>]`) live in the vault and are copied to each agent's
 * native location. Two-way against the content hash of the last sync: the side that changed wins (agents often edit
 * the native file directly); both changed = conflict, nothing written until `prefer` picks a side.
 */
export interface SyncResult { written: string[]; adopted: string[]; conflicts: string[]; stale: string[]; errors: string[]; unchanged: number }
export type Prefer = 'vault' | 'target';

interface Pair {
  key: string;
  target: string;
  /** canonical content on the vault side, null if absent */
  vault: Buffer | null;
  canon(target: Buffer): Buffer;
  isEmpty(target: Buffer): boolean;
  toTarget(existing: Buffer | null): Buffer;
  adopt(target: Buffer): Promise<void>;
}

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
/** rules and text skills compare as LF text without BOM and leading blank lines, ending in one newline */
const canonText = (s: string) => Buffer.from(normalize(s).replace(/^\n+/, '').replace(/\n*$/, '\n'));
const TEXT_EXTS = new Set(['.md', '.txt', '.json', '.yaml', '.yml', '.toml', '.ts', '.js', '.mjs', '.cjs', '.py', '.ps1', '.sh', '.css', '.html', '.xml', '.editorconfig']);
const isTextFile = (rel: string) => TEXT_EXTS.has(path.extname(rel).toLowerCase()) || path.basename(rel).toLowerCase() === '.editorconfig';

/** Format LF canonical text using the native target file's existing BOM and CRLF conventions. */
function formatLikeExisting(lfText: string, existing: Buffer | null): Buffer {
  const ex = existing?.toString('utf8') ?? '';
  let s = lfText;
  if (/\r\n/.test(ex)) s = s.replace(/\n/g, '\r\n');
  return Buffer.from((ex.startsWith('\uFEFF') ? '\uFEFF' : '') + s);
}

async function readOpt(p: string): Promise<Buffer | null> {
  try {
    return await fs.readFile(p);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw e;
  }
}

const SKIP = new Set(['__pycache__', 'node_modules', '.git']);

async function listRel(dir: string, rel = ''): Promise<string[]> {
  const ents = await fs.readdir(path.join(dir, rel), { withFileTypes: true }).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return [];
    throw e;
  });
  const out: string[] = [];
  for (const e of ents) {
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) { if (!SKIP.has(e.name)) out.push(...(await listRel(dir, r))); }
    else if (e.isFile() && !e.name.startsWith('.amem-')) out.push(r);
  }
  return out;
}

async function rulePairs(cfg: Config, errors: string[]): Promise<Pair[]> {
  const dir = path.join(cfg.vault, 'rules');
  const out: Pair[] = [];
  for (const name of (await listRel(dir)).filter((n) => n.endsWith('.md') && !n.includes('/'))) {
    const file = path.join(dir, name);
    let parsed;
    try {
      parsed = parse(await fs.readFile(file, 'utf8'));
    } catch (e) {
      errors.push(`rules/${name}: ${(e as Error).message}`); // one broken rule must not stop the others
      continue;
    }
    const { meta, body, doc } = parsed;
    const target = (meta.targets as Record<string, string> | undefined)?.[cfg.host];
    if (!target) continue;
    out.push({
      key: `rules/${name}`,
      target: path.resolve(expandHome(target)),
      vault: canonText(body),
      canon: (t) => canonText(t.toString('utf8')),
      isEmpty: (t) => normalize(t.toString('utf8')).trim().length === 0,
      toTarget: (existing) => formatLikeExisting(canonText(body).toString('utf8'), existing),
      adopt: (t) => atomicWrite(file, serialize(meta, canonText(t.toString('utf8')).toString('utf8'), doc)),
    });
  }
  return out;
}

async function skillPairs(cfg: Config): Promise<Pair[]> {
  const raw = await readOpt(path.join(cfg.vault, '.amv.json'));
  if (!raw) return [];
  const amv = parseJson<{ skills_dir?: Record<string, string> }>(raw.toString('utf8'));
  const rawRoot = amv.skills_dir?.[cfg.host];
  if (!rawRoot) return [];
  const root = path.resolve(expandHome(rawRoot));
  const src = path.join(cfg.vault, 'skills');
  const out: Pair[] = [];
  for (const skill of (await fs.readdir(src, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory())) {
    const vFiles = await listRel(path.join(src, skill.name));
    // files an agent added on the native side of a managed skill come back into the vault
    const tFiles = await listRel(path.join(root, skill.name));
    // on case-insensitive Windows NTFS, merge differing cases under the vault's canonical casing
    const merged = new Map<string, string>();
    for (const rel of vFiles) merged.set(process.platform === 'win32' ? rel.toLowerCase() : rel, rel);
    for (const rel of tFiles) {
      const k = process.platform === 'win32' ? rel.toLowerCase() : rel;
      if (!merged.has(k)) merged.set(k, rel);
    }
    for (const rel of merged.values()) {
      const vFile = path.join(src, skill.name, rel);
      const rawVault = await readOpt(vFile);
      const text = isTextFile(rel);
      const vault = rawVault && (text ? canonText(rawVault.toString('utf8')) : rawVault);
      out.push({
        key: `skills/${skill.name}/${rel}`,
        target: path.join(root, skill.name, rel),
        vault,
        canon: (t) => (text ? canonText(t.toString('utf8')) : t),
        isEmpty: (t) => (text ? normalize(t.toString('utf8')).trim().length === 0 : t.length === 0),
        toTarget: (existing) => (text ? formatLikeExisting(vault!.toString('utf8'), existing) : vault!),
        adopt: (t) => atomicWrite(vFile, text ? canonText(t.toString('utf8')) : t),
      });
    }
  }
  return out;
}

export async function syncAll(
  cfg: Config,
  { dryRun = false, prefer, lockTimeoutMs = 10_000 }: { dryRun?: boolean; prefer?: Prefer; lockTimeoutMs?: number } = {},
): Promise<SyncResult> {
  await fs.access(cfg.vault); // a missing vault is not "every rule was deleted": that would wipe the baseline below
  // own lock: a busy vault writer must not hold up a session start
  return withLock(cfg.cache, async () => {
    const res: SyncResult = { written: [], adopted: [], conflicts: [], stale: [], errors: [], unchanged: 0 };
    const statePath = path.join(cfg.cache, 'sync-state.json');
    const prev = (await readOpt(statePath))?.toString('utf8') ?? '{}';
    let state: Record<string, string> = {};
    try {
      const j = JSON.parse(prev);
      if (j && typeof j === 'object' && !Array.isArray(j)) state = j;
      else throw new Error('not an object');
    } catch (e) {
      // without a base every difference becomes a conflict: nothing is overwritten
      res.errors.push(`sync-state.json unreadable (${(e as Error).message}); rebuilding`);
    }
    const pairs: Pair[] = [];
    for (const build of [() => rulePairs(cfg, res.errors), () => skillPairs(cfg)])
      try {
        pairs.push(...(await build()));
      } catch (e) {
        res.errors.push((e as Error).message);
      }
    const seen = new Set<string>();
    for (const p of pairs) {
      seen.add(p.key);
      try {
        const raw = await readOpt(p.target);
        const t = raw && p.canon(raw);
        const base = state[p.key];
        const v = p.vault;
        if (v && t && v.equals(t)) {
          state[p.key] = sha(v);
          res.unchanged++;
          continue;
        }
        let action: 'write' | 'adopt' | 'conflict' | 'stale';
        if (!v) action = base ? 'stale' : 'adopt'; // only on the native side: deleted in the vault, or added by an agent
        else if (!t) action = 'write';
        else if (sha(t) === base) action = 'write';
        // an emptied or whitespace-only native file is far more likely a tool accident than an edit: never spread it into the vault
        else if (sha(v) === base && !p.isEmpty(raw!)) action = 'adopt';
        else action = prefer === 'vault' ? 'write' : prefer === 'target' ? 'adopt' : 'conflict';
        if (action === 'stale') res.stale.push(p.target);
        else if (action === 'conflict') res.conflicts.push(`${p.key} ⇄ ${p.target}`);
        else if (action === 'write') {
          if (!dryRun) await atomicWrite(p.target, p.toTarget(raw));
          res.written.push(p.target);
          state[p.key] = sha(v!);
        } else {
          if (!dryRun) await p.adopt(raw!);
          res.adopted.push(p.key);
          state[p.key] = sha(t!);
        }
      } catch (e) {
        res.errors.push(`${p.key}: ${(e as Error).message}`);
      }
    }
    // forget files gone from both sides, or a later file of the same name would be taken for a vault deletion
    if (!res.errors.length) for (const k of Object.keys(state)) if (!seen.has(k)) delete state[k];
    const next = JSON.stringify(state, null, 1);
    if (!dryRun && next !== prev) await atomicWrite(statePath, next);
    return res;
  }, { name: 'sync', timeoutMs: lockTimeoutMs });
}
