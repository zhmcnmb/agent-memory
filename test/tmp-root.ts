import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// tests mkdtemp under os.tmpdir() without cleanup; give the run one root and drop it afterwards
export default function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'amem-test-'));
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  process.env.AMEM_CACHE = path.join(dir, 'cache'); // a CLI spawned by a test must never touch the user's real cache
  return () => rmSync(dir, { recursive: true, force: true });
}
