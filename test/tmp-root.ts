import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// tests mkdtemp under os.tmpdir() without cleanup; give the run one root and drop it afterwards
export default function setup() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'amem-test-'));
  process.env.TMPDIR = process.env.TEMP = process.env.TMP = dir;
  return () => rmSync(dir, { recursive: true, force: true });
}
