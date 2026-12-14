/**
 * amem for Pi: injects the session brief into the system prompt and exposes the amem tools natively
 * (Pi has no MCP). Reuses the MCP server's tool schemas and handlers; requires `npm run build` in the package root.
 * Install: add the absolute path of this file to `packages` in ~/.pi/agent/settings.json.
 */
import { brief } from '../../dist/core/brief.js';
import { loadConfig } from '../../dist/core/config.js';
import { callTool, toText, TOOLS } from '../../dist/mcp/server.js';

export default function (pi: any) {
  let snapshot: string | null = null;
  const cfg = () => loadConfig({ agent: 'pi' });

  // snapshot once per session so the system prompt stays byte-stable across turns (prefix cache)
  pi.on('session_start', async () => {
    try {
      snapshot = (await brief(cfg(), { agent: 'pi', cwd: process.cwd() })).text;
    } catch (e) {
      snapshot = `[amem] brief 失败，已跳过：${(e as Error).message}`;
    }
  });

  pi.on('before_agent_start', async (event: { systemPrompt: string }) => {
    if (!snapshot) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${snapshot}` };
  });

  for (const t of TOOLS.filter((t) => t.name !== 'amem_brief')) {
    pi.registerTool({
      name: t.name,
      label: t.name,
      description: t.description,
      parameters: t.inputSchema,
      async execute(_id: string, params: Record<string, unknown>) {
        try {
          const out = await callTool(cfg(), t.name, params ?? {});
          return { content: [{ type: 'text', text: toText(out) }], details: {} };
        } catch (e) {
          return { content: [{ type: 'text', text: `amem error: ${(e as Error).message}` }], details: {}, isError: true };
        }
      },
    });
  }
}
