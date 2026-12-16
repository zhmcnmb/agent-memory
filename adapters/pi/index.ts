/**
 * amem for Pi: injects the session brief into the system prompt and exposes the amem tools natively
 * (Pi has no MCP). Reuses the MCP server's tool schemas and handlers; requires `npm run build` in the package root.
 * Install: add the absolute path of this file to `packages` in ~/.pi/agent/settings.json.
 */
import { fileURLToPath } from 'node:url';
import { maybeSpawnAutoConsolidate } from '../../dist/core/auto_consolidate.js';
import { brief } from '../../dist/core/brief.js';
import { loadConfig } from '../../dist/core/config.js';
import { recall } from '../../dist/core/recall.js';
import { syncAll } from '../../dist/core/sync.js';
import { independentAt, INDEPENDENT_TOOLS } from '../../dist/core/independent.js';
import { callTool, toText, TOOLS } from '../../dist/mcp/server.js';

export default function (pi: any) {
  let snapshot: string | null = null;
  let sessionProjectId: string | null = null;
  const recalled = new Set<string>();
  const cfg = () => loadConfig({ agent: 'pi' });
  // Pi runs in the session's cwd, so the marker or AMEM_INDEPENDENT decides once: independent sessions see read-only background tools and never sync
  const independent = independentAt(process.cwd(), process.env);

  // snapshot once per session so the system prompt stays byte-stable across turns (prefix cache)
  pi.on('session_start', async () => {
    try {
      const c = cfg();
      const en = c.lang === 'en';
      const s = independent ? { conflicts: [], errors: [] } : await syncAll(c, { lockTimeoutMs: 300 }).catch((e: Error) => ({ conflicts: [], errors: [e.message] }));
      const extraHints: string[] = [];
      if (s.conflicts.length)
        extraHints.push(
          en
            ? `[amem] personal rules/skills changed on both sides (skipped): ${s.conflicts.join('; ')}. Run amem sync --prefer vault|target.`
            : `[amem] 个人规则/技能两边都改过，未同步：${s.conflicts.join('；')}。运行 amem sync --prefer vault|target 处理。`,
        );
      if (s.errors.length && !/lock busy/.test(s.errors.join()))
        extraHints.push(
          en
            ? `[amem] rules/skills sync error: ${s.errors.slice(0, 3).join('; ')}. Run amem sync for details.`
            : `[amem] 规则/技能同步出错：${s.errors.slice(0, 3).join('；')}。运行 amem sync 查看。`,
        );
      const b = await brief(c, { agent: 'pi', cwd: process.cwd(), extraHints, independent });
      snapshot = b.text;
      sessionProjectId = b.projectId;
      if (!independent && b.consolidationDue?.due) {
        await maybeSpawnAutoConsolidate(c, fileURLToPath(new URL('../../dist/cli/main.js', import.meta.url)), b.consolidationDue);
      }
    } catch (e) {
      snapshot = `[amem] brief failed (skipped): ${(e as Error).message}`;
    }
  });

  pi.on('before_agent_start', async (event: { systemPrompt: string; messageType?: string; prompt?: string }) => {
    const systemPrompt = snapshot ? `${event.systemPrompt}\n\n${snapshot}` : undefined;
    // per-turn recall goes in a hidden message, not the system prompt, so the prompt prefix stays cacheable
    let content = '';
    if (!independent && event.messageType === 'user' && event.prompt) {
      try {
        content = (await recall(cfg(), { prompt: event.prompt, cwd: process.cwd(), seen: recalled })).text;
      } catch {
        // fail-open: a bad config must not cost this turn its brief snapshot
      }
    }
    if (!systemPrompt && !content) return;
    return { ...(systemPrompt && { systemPrompt }), ...(content && { message: { customType: 'amem-recall', content, display: false } }) };
  });

  for (const t of TOOLS.filter((t) => (independent ? INDEPENDENT_TOOLS.has(t.name) : t.name !== 'amem_brief'))) {
    pi.registerTool({
      name: t.name,
      label: t.name,
      description: t.description,
      parameters: t.inputSchema,
      async execute(_id: string, params: Record<string, unknown>) {
        try {
          const args = t.name === 'amem_search' && sessionProjectId && !params?.project ? { ...params, project: sessionProjectId } : (params ?? {});
          const out = await callTool(cfg(), t.name, args, { independent });
          return { content: [{ type: 'text', text: toText(out) }], details: {} };
        } catch (e) {
          return { content: [{ type: 'text', text: `amem error: ${(e as Error).message}` }], details: {}, isError: true };
        }
      },
    });
  }
}
