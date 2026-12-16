import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';
import type { Config } from './config.js';
import { assertSafeSegment, newId, noonOn, type MemRecord } from './model.js';
import { redact } from './redact.js';
import { remember } from './records.js';
import { scanAll } from './vault.js';

export async function addJournal(cfg: Config, project: string, title: string, body: string, supersedes?: string[], topicKey?: string): Promise<MemRecord> {
  const pid = assertSafeSegment(project, 'project id');
  // a project is born with its first journal: give it a card so every brief lists the name and later sessions reuse it
  // (paths/aliases stay for a human or agent who knows the directories; a concurrent writer may have just created it)
  if (!existsSync(path.join(cfg.vault, 'projects', pid, 'project.md'))) await remember(cfg, { kind: 'project', title: pid, body: '' }).catch(() => {});
  return remember(cfg, { kind: 'journal', title, body, projects: [pid], supersedes, ...(topicKey ? { topic_key: topicKey } : {}) });
}

// compare instants, not strings: Linux and Windows write different UTC offsets
const t = (r: MemRecord) => Date.parse(r.meta.created) || 0; // hand-broken dates sort last instead of scrambling the order
export const byNewest = (a: MemRecord, b: MemRecord) => t(b) - t(a) || (a.meta.id < b.meta.id ? 1 : -1);

export async function journalEntries(cfg: Config, project?: string, all?: MemRecord[]): Promise<MemRecord[]> {
  return (all ?? (await scanAll(cfg)))
    .filter((r) => r.meta.kind === 'journal' && r.meta.status === 'active' && !r.meta.private && (!project || r.meta.projects?.[0] === project))
    .sort(byNewest);
}

/** `## YYYY-MM-DD · agent · [project] title (id)` + body; the id is what supersedes takes. */
export const journalHead = (r: MemRecord, withProject: boolean) =>
  `${r.meta.created.slice(0, 10)} · ${r.meta.source.agent} · ${withProject ? `[${r.meta.projects?.[0]}] ` : ''}${r.meta.title} (${r.meta.id})`;

export function renderJournal(entries: MemRecord[], withProject = false): string {
  return entries.map((r) => `## ${journalHead(r, withProject)}\n${r.body.trim()}`).join('\n\n');
}

const HEAD = /^## (\d{4}-\d{2}-\d{2})\s*(?:·\s*([^·\n]+?)\s*·\s*)?(.+?)\s*$/;

export interface ImportResult { imported: number; skipped: number; unparsed: string[] }

/**
 * Split an old journal.md at `## ` headings into one record per entry (status active: they were curated by hand).
 * Idempotent: each entry carries a content hash and is skipped on re-import.
 */
export async function importJournal(cfg: Config, file: string, project: string, { dryRun = false } = {}): Promise<ImportResult> {
  assertSafeSegment(project, 'project id');
  const text = (await fs.readFile(file, 'utf8')).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const blocks = text.split(/^(?=## )/m).filter((b) => b.startsWith('## '));
  const seen = new Set((await scanAll(cfg)).map((r) => (r.meta.import as { hash?: string } | undefined)?.hash).filter(Boolean));
  const res: ImportResult = { imported: 0, skipped: 0, unparsed: [] };
  // files list newest first; create oldest first so ULIDs follow the original order within a day
  for (const [n, block] of blocks.reverse().entries()) {
    const [head, ...rest] = block.trimEnd().split('\n');
    const m = HEAD.exec(head);
    if (!m) {
      res.unparsed.push(head);
      continue;
    }
    const hash = createHash('sha256').update(block.trim()).digest('hex').slice(0, 16);
    if (seen.has(hash)) {
      res.skipped++;
      continue;
    }
    const agent = (m[2] ?? 'unknown').trim();
    if (dryRun) {
      res.imported++;
      continue;
    }
    await remember(
      { ...cfg, agent },
      {
        kind: 'journal',
        title: m[3],
        body: redact(rest.join('\n').trim() || '-'),
        projects: [project],
        status: 'active',
        created: noonOn(m[1], cfg.timezone), // same-day order comes from the id
        id: newId('journal', Date.now() + n),
        extra: { import: { source: 'journal', hash } },
      },
    );
    res.imported++;
  }
  return res;
}
