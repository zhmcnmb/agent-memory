import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/** Backstop only, for a reused PID: a live holder is never evicted before this. Vault writes take milliseconds. */
const HARD_TTL_MS = 120_000;

interface Owner { pid: number; host: string; at: number; token: string }

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

async function readOwner(dir: string): Promise<Owner | null> {
  try {
    return JSON.parse(await fs.readFile(path.join(dir, 'owner.json'), 'utf8')) as Owner;
  } catch {
    return null;
  }
}

async function stale(dir: string): Promise<boolean> {
  const o = await readOwner(dir);
  if (o) return Date.now() - o.at > HARD_TTL_MS || (o.host === os.hostname() && !alive(o.pid));
  // owner.json not written yet (holder between mkdir and write) or holder crashed right there
  const st = await fs.stat(dir).catch(() => null);
  return !!st && Date.now() - st.mtimeMs > 5_000;
}

/** Remove a lock dir with retries for Windows transient EBUSY/EPERM when a contender reads owner.json concurrently. */
async function rmDir(dir: string): Promise<void> {
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 40 });
}

/** Cross-process mutex: `mkdir` is atomic on NTFS and POSIX. Lives in the cache dir (per host), never in the vault. */
export async function withLock<T>(cacheDir: string, fn: () => Promise<T>, { timeoutMs = 10_000, name = 'vault' } = {}): Promise<T> {
  const dir = path.join(cacheDir, 'locks', `${name}.lock`);
  await fs.mkdir(path.dirname(dir), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  for (let wait = 10; ; wait = Math.min(wait * 2, 200)) {
    try {
      await fs.mkdir(dir);
      break;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      if (await stale(dir)) {
        // rename first so only one contender removes it
        const grave = `${dir}.stale-${randomBytes(4).toString('hex')}`;
        if (await fs.rename(dir, grave).then(() => true, () => false)) await rmDir(grave).catch(() => {});
        continue;
      }
      if (Date.now() > deadline) throw new Error(`lock busy: ${dir}`);
      await new Promise((r) => setTimeout(r, wait + Math.random() * wait));
    }
  }
  const token = randomBytes(8).toString('hex');
  let ownerWritten = false;
  try {
    await fs.writeFile(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid, host: os.hostname(), at: Date.now(), token } satisfies Owner));
    ownerWritten = true;
    return await fn();
  } finally {
    // release only our own lock: if it was reclaimed meanwhile, the directory belongs to someone else
    const cur = await readOwner(dir);
    if (ownerWritten ? cur?.token === token : cur === null) {
      // rename out of the lock path first so waiting contenders can acquire immediately even if Windows holds owner.json briefly
      const grave = `${dir}.rel-${randomBytes(4).toString('hex')}`;
      if (await fs.rename(dir, grave).then(() => true, () => false)) await rmDir(grave).catch(() => {});
      else await rmDir(dir).catch(() => {});
    }
  }
}
