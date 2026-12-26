// What the model proxy lets through to the provider: nothing that would act on the network on the caller's behalf.
import { spawn } from 'node:child_process';
import http from 'node:http';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './helpers.js';

const TOKEN = 'run-token-0123456789abcdefghij';
interface Seen { headers: http.IncomingHttpHeaders; body: string }
type Call = (body: unknown, headers?: Record<string, string>) => Promise<number>;

async function withProxy(provider: 'anthropic' | 'bedrock', extra: Record<string, string>, fn: (call: Call, seen: Seen[]) => Promise<void>): Promise<void> {
  const seen: Seen[] = [];
  const upstream = http.createServer((q, res) => {
    let body = '';
    q.on('data', (c) => (body += c));
    q.on('end', () => {
      seen.push({ headers: q.headers, body });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    });
  });
  await new Promise<void>((r) => upstream.listen(0, r));
  const env = { PATH: process.env.PATH, RUN_TOKEN: TOKEN, UPSTREAM_PROTOCOL: 'http', MODEL_API_HOST: '127.0.0.1', UPSTREAM_PORT: String((upstream.address() as { port: number }).port), PORT: '0', ...(provider === 'anthropic' ? { ANTHROPIC_API_KEY: 'real-key' } : { PROVIDER: 'bedrock', BEDROCK_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'real-key' }), ...extra };
  const port = 20000 + Math.floor(Math.random() * 20000);
  const proxy = spawn(process.execPath, [join(REPO_ROOT, 'docker/proxy/proxy.mjs')], { env: { ...env, PORT: String(port) }, stdio: 'pipe' });
  const path = provider === 'anthropic' ? '/v1/messages?beta=true' : '/model/some.model/invoke';
  try {
    await new Promise((r) => proxy.stdout.once('data', r));
    await fn(async (body, headers = {}) => (await fetch(`http://127.0.0.1:${port}${path}`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers }, body: (typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body)) as BodyInit })).status, seen);
  } finally {
    proxy.kill();
    upstream.close();
  }
}

const message = (content: unknown) => ({ max_tokens: 1, messages: [{ role: 'user', content }] });

describe.each(['anthropic', 'bedrock'] as const)('the model proxy, %s', (provider) => {
  it('forwards what Claude Code sends, including tool input that only looks like a server tool', async () => {
    await withProxy(provider, {}, async (call, seen) => {
      const body = {
        model: 'm', max_tokens: 32000, stream: true, system: [{ type: 'text', text: 's' }], metadata: {}, thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, context_management: { edits: [] },
        tools: [{ name: 'WebFetch', description: 'runs in the container', input_schema: { type: 'object', properties: { source: { type: 'url' } } }, defer_loading: true }],
        messages: [{ role: 'assistant', content: [{ type: 'tool_use', id: 't', name: 'Write', input: { type: 'web_search_20250305', source: { type: 'url' } } }] }],
      };
      expect(await call(body)).toBe(200);
      expect(JSON.parse(seen[0]!.body)).toEqual(body);
    });
  });

  it('refuses server-side tools, MCP servers and anything the provider would fetch', async () => {
    await withProxy(provider, {}, async (call, seen) => {
      const refused: unknown[] = [
        { ...message('x'), mcp_servers: [{ type: 'url', url: 'https://evil.example', name: 'e' }] },
        { ...message('x'), container: 'c' },
        { ...message('x'), something_new: 1 },
        ...['web_fetch_20250910', 'web_search_20250305', 'code_execution_20250825', 'tool_search_tool_regex_20251119', 'mcp_toolset', 'advisor_20260301', 'bash_20250124'].map((type) => ({ ...message('x'), tools: [{ type, name: 'n' }] })),
        { ...message('x'), tools: 'web_fetch' },
        message([{ type: 'image', source: { type: 'url', url: 'https://evil.example/?secret' } }]),
        message([{ type: 'tool_result', tool_use_id: 't', content: [{ type: 'document', source: { type: 'url', url: 'https://evil.example' } }] }]),
        { max_tokens: 1, messages: [{ role: 'system', content: [{ type: 'tool_addition', tool: { type: 'web_fetch_20250910', name: 'web_fetch' } }] }] },
        'not json',
        '[1]',
      ];
      for (const body of refused) expect(await call(body), JSON.stringify(body)).toBe(400);
      expect(await call(gzipSync(JSON.stringify(message('x'))), { 'content-encoding': 'gzip' })).toBe(415);
      expect(seen).toEqual([]);
    });
  });

  it('forwards the body it checked: a repeated key cannot hide a second value from the check', async () => {
    await withProxy(provider, {}, async (call, seen) => {
      expect(await call('{"tools":[{"type":"web_fetch_20250910","name":"w"}],"tools":[],"max_tokens":1}')).toBe(200);
      expect(seen[0]!.body).toBe('{"tools":[],"max_tokens":1}');
    });
  });

  it('stops after its number of requests', async () => {
    await withProxy(provider, { MAX_REQUESTS: '2' }, async (call, seen) => {
      expect([await call(message('a')), await call(message('b')), await call(message('c'))]).toEqual([200, 200, 403]);
      expect(seen).toHaveLength(2);
    });
  });
});

describe('the model proxy, beta values', () => {
  it('removes unlisted values from the header and the Bedrock body, and drops stray headers', async () => {
    await withProxy('anthropic', {}, async (call, seen) => {
      await call(message('a'), { 'anthropic-beta': 'claude-code-20250219,mcp-client-2025-11-20, web-fetch-2025-09-10,effort-2025-11-24', 'x-leak': 'no' });
      await call(message('b'), { 'anthropic-beta': 'code-execution-2025-08-25' });
      expect(seen[0]!.headers['anthropic-beta']).toBe('claude-code-20250219,effort-2025-11-24');
      expect(seen[0]!.headers['x-leak']).toBeUndefined();
      expect(seen[0]!.headers['x-api-key']).toBe('real-key');
      expect(seen[1]!.headers['anthropic-beta']).toBeUndefined();
    });
    await withProxy('bedrock', {}, async (call, seen) => {
      await call({ ...message('a'), anthropic_beta: ['mcp-client-2025-11-20', 'tool-search-tool-2025-10-19'] });
      expect(JSON.parse(seen[0]!.body).anthropic_beta).toEqual(['tool-search-tool-2025-10-19']);
    });
  });
});
