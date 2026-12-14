import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

describe('amem-mcp over stdio', () => {
  it('lists 8 tools (no amem_brief for a hooked host), writes and finds Chinese, returns duplicates', async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'amem-m-'));
    mkdirSync(path.join(root, 'vault'));
    const server = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist/mcp/server.js');
    const p = spawn(process.execPath, [server, '--agent', 'codex'], {
      cwd: root,
      env: { ...process.env, AMEM_VAULT: path.join(root, 'vault'), AMEM_CACHE: path.join(root, 'cache'), AMEM_HOST: 'host-a', AMEM_CONFIG: path.join(root, 'none.json') },
    });
    const pending = new Map<number, (v: any) => void>();
    createInterface({ input: p.stdout }).on('line', (l) => {
      const m = JSON.parse(l);
      pending.get(m.id)?.(m);
    });
    let id = 0;
    const rpc = (method: string, params?: object) =>
      new Promise<any>((res) => {
        pending.set(++id, res);
        p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });
    const call = async (name: string, args: object) => {
      const r = (await rpc('tools/call', { name, arguments: args })).result;
      const text = r.content[0].text;
      return { isError: !!r.isError, text, json: (() => { try { return JSON.parse(text); } catch { return null; } })() };
    };

    expect((await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {} })).result.serverInfo.name).toBe('amem');
    p.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
    const tools = (await rpc('tools/list')).result.tools.map((t: any) => t.name);
    expect(tools).toHaveLength(8);
    expect(tools).not.toContain('amem_brief');
    expect(tools).not.toContain('amem_approve');

    const w = await call('amem_remember', { kind: 'lesson', title: 'Redis 缓存并发击穿', body: '先加互斥锁保护热点键。', platforms: ['windows'] });
    expect(w.isError).toBe(false);
    expect((await call('amem_search', { query: '缓存击穿' })).json[0].id).toBe(w.json.id);
    expect((await call('amem_get', { id: w.json.id })).json.body).toBe('先加互斥锁保护热点键。\n');

    expect((await call('amem_remember', { kind: 'preference', title: '回答先给结论', body: '先结论后证据。' })).json.status).toBe('active');
    expect((await call('amem_remember', { kind: 'journal', title: 'x', body: 'y' })).isError).toBe(true);

    const dup = await call('amem_remember', { kind: 'lesson', title: 'Redis 缓存并发击穿', body: '先加互斥锁保护热点键。' });
    expect(dup.isError).toBe(true);
    expect(dup.json.possible_duplicates[0].id).toBe(w.json.id);

    expect((await call('amem_journal_add', { project: 'P', title: '完成 MCP 联调', body: '- 做了：MCP' })).isError).toBe(false);
    expect((await call('amem_journal_show', { project: 'P' })).text).toMatch(/· codex · 完成 MCP 联调/);
    expect((await call('amem_journal_add', { title: 'no project', body: '-' })).json.message).toMatch(/no project/);

    // consolidation: new records come with their likely duplicates; a multi-merge keeps both sources traceable
    const w2 = await call('amem_remember', { kind: 'lesson', title: '缓存击穿先加互斥锁', body: 'Redis 热点键击穿：加互斥锁防回源风暴。', force: true });
    const plan = (await call('amem_consolidate', {})).json;
    expect(plan.items.find((i: any) => i.id === w2.json.id).neighbors[0].id).toBe(w.json.id);
    const m = await call('amem_supersede', { old_ids: [w.json.id, w2.json.id], title: 'Redis 缓存击穿先加互斥锁', body: 'Redis 热点键击穿：先加互斥锁防回源风暴。' });
    expect(m.json.supersedes).toEqual([w.json.id, w2.json.id]);
    expect((await call('amem_get', { id: w2.json.id })).json.meta).toMatchObject({ status: 'superseded', superseded_by: m.json.id });
    expect((await call('amem_supersede', { title: 't', body: 'b' })).isError).toBe(true);
    await call('amem_consolidate', { done: true });
    expect((await call('amem_consolidate', {})).json).toMatchObject({ added: 0, items: [] });
    p.kill();
  }, 30_000);
});
