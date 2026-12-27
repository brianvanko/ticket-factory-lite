import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentEnv, buildClaudeArgs, CODER_DENIED, CODER_TOOLS, extractJson, HostClaude, modelAuthKind, parseStream, REVIEWER_DENIED, REVIEWER_TOOLS, toResult, type ClaudeRequest } from '../src/claude.js';
import { signRequest } from '../docker/proxy/sigv4.mjs';
import { egressRunArgs, egressVariables } from '../src/egress.js';
import { agentContainerArgs, dockerModelAccess } from '../src/sandbox.js';
import { cleanupTemps, REPO_ROOT, tempDir } from './helpers.js';

afterEach(cleanupTemps);
const req = (over: Partial<ClaudeRequest> = {}): ClaudeRequest => ({ prompt: 'do it', cwd: tempDir(), model: 'sonnet', maxTurns: 12, timeoutMs: 30_000, allowedTools: CODER_TOOLS, disallowedTools: CODER_DENIED, permissionMode: 'acceptEdits', logFile: join(tempDir(), 'agent.jsonl'), ...over });

/** A stand-in `claude` that prints the given stream and optionally waits. */
function fakeBin(script: string): string {
  const file = join(tempDir(), 'claude');
  writeFileSync(file, `#!/usr/bin/env node\n${script}\n`);
  chmodSync(file, 0o755);
  return file;
}
const RESULT = (extra: object = {}): string => JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 4, total_cost_usd: 0.42, result: 'all done', permission_denials: [], ...extra });

describe('Claude Code arguments', () => {
  it('runs headless with explicit tools, a permission mode, a turn limit and no session on disk', () => {
    const args = buildClaudeArgs(req({ maxBudgetUsd: 2.5, jsonSchema: { type: 'object' }, addDirs: ['/skills'] }));
    expect(args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--no-session-persistence']));
    const value = (flag: string): string => args[args.indexOf(flag) + 1]!;
    expect(value('--model')).toBe('sonnet');
    expect(value('--max-turns')).toBe('12');
    expect(value('--permission-mode')).toBe('acceptEdits');
    expect(value('--permission-prompts')).toBe('none');
    expect(value('--allowedTools')).toBe('Read,Edit,Write,Glob,Grep,Bash,Skill,TodoWrite');
    expect(value('--disallowedTools')).toContain('Bash(git push:*)');
    expect(value('--disallowedTools')).toContain('WebFetch');
    // Killing by name would reach other runs on the same machine.
    expect(value('--disallowedTools')).toContain('Bash(pkill:*)');
    expect(value('--disallowedTools')).toContain('Bash(killall:*)');
    expect(value('--max-budget-usd')).toBe('2.50');
    expect(value('--json-schema')).toBe('{"type":"object"}');
    expect(value('--add-dir')).toBe('/skills');
    // The prompt travels on stdin, never as an argument.
    expect(args).not.toContain('do it');
  });

  it('never disables permission checks', () => {
    const args = buildClaudeArgs(req());
    expect(args.join(' ')).not.toMatch(/dangerously|bypassPermissions/);
    expect(() => buildClaudeArgs(req({ permissionMode: 'bypassPermissions' as never }))).toThrow(/never runs Claude Code with permission checks off/);
  });

  it('gives the reviewer read-only tools', () => {
    expect(REVIEWER_TOOLS).toEqual(['Read', 'Glob', 'Grep']);
    for (const t of ['Edit', 'Write', 'Bash']) expect(REVIEWER_DENIED).toContain(t);
  });
});

describe('credential separation', () => {
  const host = {
    PATH: '/usr/bin', HOME: '/home/u', ANTHROPIC_API_KEY: 'sk-ant-model', CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'b',
    FACTORY_GITHUB_TOKEN: 'ghp_x', GITHUB_TOKEN: 'ghs_x', GH_TOKEN: 'gho_x', GH_APP_PRIVATE_KEY: 'pem', GH_APP_ID: '1', JIRA_API_TOKEN: 'jira', JIRA_EMAIL: 'e', NPM_TOKEN: 'npm', DATABASE_URL: 'postgres://', SSH_AUTH_SOCK: '/tmp/agent.sock', ACTIONS_RUNTIME_TOKEN: 't',
  };

  it('the agent process gets model access and nothing privileged', () => {
    const env = agentEnv(host);
    expect(env).toMatchObject({ ANTHROPIC_API_KEY: 'sk-ant-model', CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', PATH: '/usr/bin' });
    for (const k of ['FACTORY_GITHUB_TOKEN', 'GITHUB_TOKEN', 'GH_TOKEN', 'GH_APP_PRIVATE_KEY', 'GH_APP_ID', 'JIRA_API_TOKEN', 'JIRA_EMAIL', 'NPM_TOKEN', 'DATABASE_URL', 'SSH_AUTH_SOCK', 'ACTIONS_RUNTIME_TOKEN']) expect(env).not.toHaveProperty(k);
  });

  it('an unset secret that arrives as an empty string does not shadow the one that is set', () => {
    const env = agentEnv({ PATH: '/usr/bin', ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token' });
    expect(env).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('oauth-token');
    expect(modelAuthKind({ ANTHROPIC_API_KEY: '', CLAUDE_CODE_OAUTH_TOKEN: 't' })).toBe('Claude Code OAuth token');
  });

  it('names the model access in use', () => {
    expect(modelAuthKind({ CLAUDE_CODE_USE_BEDROCK: '1' })).toBe('Amazon Bedrock');
    expect(modelAuthKind({ ANTHROPIC_API_KEY: 'k' })).toBe('Anthropic API key');
    expect(modelAuthKind({ CLAUDE_CODE_OAUTH_TOKEN: 't' })).toBe('Claude Code OAuth token');
    expect(modelAuthKind({})).toBe('local Claude Code session');
  });

  it('a real run passes the reduced environment to the child process', async () => {
    const out = join(tempDir(), 'env.json');
    const bin = fakeBin(`require('fs').writeFileSync(${JSON.stringify(out)}, JSON.stringify(process.env)); console.log(${JSON.stringify(RESULT())});`);
    process.env.FACTORY_GITHUB_TOKEN = 'ghp_must_not_leak';
    process.env.JIRA_API_TOKEN = 'jira_must_not_leak';
    try {
      const r = await new HostClaude(bin).run(req());
      expect(r.ok).toBe(true);
    } finally {
      delete process.env.FACTORY_GITHUB_TOKEN;
      delete process.env.JIRA_API_TOKEN;
    }
    const seen = readFileSync(out, 'utf8');
    expect(seen).not.toContain('must_not_leak');
    expect(JSON.parse(seen)).toMatchObject({ CI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' });
  });

  it('the agent container has no Docker socket, no capabilities, a read-only root, and only a per-run proxy token', () => {
    const args = agentContainerArgs({ name: 'n', image: 'tfl-agent:1', memory: '4g', workspace: '/tmp/run/workspace', readOnly: false, user: '1000:1000', modelNet: 'net', proxyUrl: 'http://proxy:8080', proxyHost: 'proxy', egressUrl: 'http://egress:3128', runToken: 'run-token', claudeArgs: buildClaudeArgs(req()) });
    const s = args.join(' ');
    expect(s).toContain('--read-only');
    expect(s).toContain('--cap-drop ALL');
    expect(s).toContain('--security-opt no-new-privileges');
    expect(s).toContain('--network net');
    expect(s).not.toContain('docker.sock');
    expect(s).not.toContain('--privileged');
    expect(args.filter((a) => a === '-v').length).toBe(1);
    expect(s).toContain('-v /tmp/run/workspace:/workspace -w');
    expect(s).toContain('ANTHROPIC_API_KEY=run-token');
    expect(s).toContain('ANTHROPIC_BASE_URL=http://proxy:8080');
    expect(s).not.toMatch(/GITHUB|JIRA|GH_APP/);
    // The reviewer's copy is mounted read-only.
    expect(agentContainerArgs({ name: 'n', image: 'i', memory: '1g', workspace: '/w', readOnly: true, user: '1:1', modelNet: 'net', proxyUrl: 'u', proxyHost: 'h', egressUrl: 'e', runToken: 't', claudeArgs: [] }).join(' ')).toContain('-v /w:/workspace:ro');
    expect(() => agentContainerArgs({ name: 'n', image: 'i', memory: '1g', workspace: '/w:/etc', readOnly: false, user: '1:1', modelNet: 'net', proxyUrl: 'u', proxyHost: 'h', egressUrl: 'e', runToken: 't', claudeArgs: [] })).toThrow(/refusing to mount/);
  });

  it('the agent container sends its traffic through the registry allowlist, which mounts only its read-only configuration', () => {
    const s = agentContainerArgs({ name: 'n', image: 'i', memory: '1g', workspace: '/w', readOnly: false, user: '1:1', modelNet: 'net', proxyUrl: 'u', proxyHost: 'proxy', egressUrl: 'http://egress:3128', runToken: 't', claudeArgs: [] }).join(' ');
    for (const [k, v] of Object.entries(egressVariables('http://egress:3128'))) expect(s).toContain(`-e ${k}=${v}`);
    expect(s).toContain('-e NO_PROXY=proxy');
    const egress = egressRunArgs({ root: REPO_ROOT, name: 'run-egress', outNet: 'run-out' });
    expect(egress.slice(0, 6)).toEqual(['run', '-d', '--name', 'run-egress', '--network', 'run-out']);
    expect(egress.filter((a) => a === '-v')).toHaveLength(1);
    expect(egress.join(' ')).toContain(`-v ${join(REPO_ROOT, 'docker/egress/squid.conf')}:/etc/squid/squid.conf:ro`);
    expect(egress.join(' ')).not.toMatch(/docker\.sock|--privileged|-e /);
    expect(egress.join(' ')).toMatch(/--user proxy:proxy --read-only .*--cap-drop ALL --security-opt no-new-privileges/);
  });
});

describe('results, errors, timeouts and cancellation', () => {
  it('reads cost, turns and structured output from the result message and redacts the log', async () => {
    const bin = fakeBin(`console.log(JSON.stringify({type:'assistant',message:{content:[{type:'text',text:'token ghp_abcdefghijklmnopqrstuvwxyz0123456789'}]}})); console.log(${JSON.stringify(RESULT({ structured_output: { verdict: 'approve' } }))});`);
    const r0 = req();
    const r = await new HostClaude(bin).run(r0);
    expect(r).toMatchObject({ ok: true, costUsd: 0.42, turns: 4, subtype: 'success', resultText: 'all done', structured: { verdict: 'approve' } });
    const log = readFileSync(r0.logFile, 'utf8');
    expect(log).toContain('[redacted:github-token]');
    expect(log).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
  });

  it('a non-zero exit with a result message is judged by the message: the turn limit is not a crash', () => {
    const parsed = parseStream([RESULT({ subtype: 'error_max_turns', is_error: true, result: undefined, errors: ['max turns'] })]);
    const r = toResult(parsed, { code: 1, timedOut: false, durationMs: 1, stderr: '' }, 1000);
    expect(r).toMatchObject({ ok: false, subtype: 'error_max_turns', costUsd: 0.42 });
    expect(toResult(parseStream([RESULT({ subtype: 'error_max_budget_usd', is_error: true })]), { code: 1, timedOut: false, durationMs: 1, stderr: '' }, 1000).subtype).toBe('error_max_budget_usd');
  });

  it('no result message is a failure, with the reason from stderr', async () => {
    const r = await new HostClaude(fakeBin(`console.error('Invalid API key'); process.exit(1);`)).run(req());
    expect(r).toMatchObject({ ok: false, subtype: 'none', costUsd: null });
    expect(r.error).toMatch(/ended without a result message \(exit 1\): Invalid API key/);
  });

  it('a missing binary is reported, not thrown', async () => {
    const r = await new HostClaude('/nonexistent/claude').run(req());
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/without a result message/);
  });

  it('stops at the timeout and kills the whole process group', async () => {
    const child = join(tempDir(), 'child-alive');
    const bin = fakeBin(`require('child_process').spawn('sh', ['-c', 'sleep 2; touch ${child}'], { stdio: 'ignore' }); setTimeout(() => {}, 60000);`);
    const started = Date.now();
    const r = await new HostClaude(bin).run(req({ timeoutMs: 400 }));
    expect(r).toMatchObject({ ok: false, timedOut: true });
    expect(r.error).toMatch(/timed out/);
    expect(Date.now() - started).toBeLessThan(5000);
    await new Promise((res) => setTimeout(res, 2500));
    expect(existsSync(child)).toBe(false);
  });

  it('can be cancelled', async () => {
    const ac = new AbortController();
    const p = new HostClaude(fakeBin(`setTimeout(() => {}, 60000);`)).run(req({ signal: ac.signal }));
    setTimeout(() => ac.abort(), 200);
    const r = await p;
    expect(r).toMatchObject({ ok: false, aborted: true, error: 'cancelled' });
  });

  it('finds JSON in free text when the CLI returns no structured output', () => {
    expect(extractJson('{"a":1}')).toEqual({ a: 1 });
    expect(extractJson('Here it is:\n```json\n{"a":2}\n```\n')).toEqual({ a: 2 });
    expect(extractJson('The review: {"a":3} done')).toEqual({ a: 3 });
    expect(extractJson('nothing')).toBeUndefined();
  });
});

describe('model proxy', () => {
  it('swaps the run token for the real key, forwards only the Messages API, and refuses everything else', async () => {
    const seen: { url?: string; key?: string; auth?: string }[] = [];
    const upstream = http.createServer((q, res) => {
      seen.push({ url: q.url, key: String(q.headers['x-api-key']), auth: q.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
    }).listen(0);
    const upPort = (upstream.address() as { port: number }).port;
    const port = 20000 + Math.floor(Math.random() * 20000);
    const token = 'run-token-0123456789abcdefghij';
    const proxy = spawn(process.execPath, [join(REPO_ROOT, 'docker/proxy/proxy.mjs')], { env: { PATH: process.env.PATH, ANTHROPIC_API_KEY: 'sk-real-key', RUN_TOKEN: token, UPSTREAM_PROTOCOL: 'http', MODEL_API_HOST: '127.0.0.1', UPSTREAM_PORT: String(upPort), PORT: String(port) }, stdio: 'pipe' });
    try {
      await new Promise((res) => proxy.stdout.once('data', res));
      const call = (path: string, key: string, method = 'POST'): Promise<Response> => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { 'x-api-key': key, 'content-type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
      expect((await call('/v1/messages', token)).status).toBe(200);
      expect(seen[0]).toMatchObject({ url: '/v1/messages', key: 'sk-real-key' });
      expect((await call('/v1/messages', 'wrong-token')).status).toBe(401);
      expect((await call('/v1/messages', 'sk-real-key')).status).toBe(401);
      expect((await call('/v1/files', token)).status).toBe(403);
      expect((await call('/v1/organizations/api_keys', token, 'GET')).status).toBe(403);
      expect(seen.length).toBe(1);
      const text = await (await call('/v1/messages', 'wrong-token')).text();
      expect(text).not.toContain('sk-real-key');
    } finally {
      proxy.kill();
      upstream.close();
    }
  });
});

describe('Amazon Bedrock for an agent in a container', () => {
  const creds = { AWS_ACCESS_KEY_ID: 'AKIDEXAMPLE', AWS_SECRET_ACCESS_KEY: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY' };

  it('chooses the model access from the environment, and says what is missing', () => {
    expect(dockerModelAccess({ ANTHROPIC_API_KEY: 'k' })).toEqual({ kind: 'anthropic', apiKey: 'k' });
    // Bedrock wins when it is switched on; an empty or false switch (an unset CI variable) does not count.
    expect(dockerModelAccess({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_USE_BEDROCK: '' }).kind).toBe('anthropic');
    expect(dockerModelAccess({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_USE_BEDROCK: '0' }).kind).toBe('anthropic');
    expect(dockerModelAccess({ ANTHROPIC_API_KEY: 'k', CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_SESSION_TOKEN: 'st', ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.sonnet-v1:0', FACTORY_BEDROCK_MODELS: 'a, b', ...creds }))
      .toEqual({ kind: 'bedrock', region: 'us-east-1', accessKeyId: creds.AWS_ACCESS_KEY_ID, secretAccessKey: creds.AWS_SECRET_ACCESS_KEY, sessionToken: 'st', models: ['a', 'b'], pins: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.sonnet-v1:0' } });
    expect(dockerModelAccess({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_DEFAULT_REGION: 'eu-west-1', AWS_BEARER_TOKEN_BEDROCK: 'bk', ...creds })).toEqual({ kind: 'bedrock', region: 'eu-west-1', bearer: 'bk', models: [], pins: {} });
    expect(() => dockerModelAccess({ CLAUDE_CODE_USE_BEDROCK: '1', ...creds })).toThrow(/needs AWS_REGION/);
    expect(() => dockerModelAccess({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1; rm -rf /', ...creds })).toThrow(/needs AWS_REGION/);
    expect(() => dockerModelAccess({ CLAUDE_CODE_USE_BEDROCK: '1', AWS_REGION: 'us-east-1', AWS_PROFILE: 'work' })).toThrow(/profile or single sign-on session works in host mode only/);
    expect(() => dockerModelAccess({})).toThrow(/ANTHROPIC_API_KEY, or Amazon Bedrock/);
  });

  it('gives the agent container the run token and the proxy address, and no AWS credential', () => {
    const args = agentContainerArgs({ name: 'n', image: 'i', memory: '1g', workspace: '/w', readOnly: false, user: '1:1', modelNet: 'net', proxyUrl: 'http://proxy:8080', proxyHost: 'proxy', egressUrl: 'e', runToken: 'run-token', claudeArgs: [], bedrock: { region: 'us-east-1', pins: { ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.sonnet-v1:0' } } });
    const env = Object.fromEntries(args.flatMap((a, i) => (args[i - 1] === '-e' ? [a.split(/=(.*)/s).slice(0, 2) as [string, string]] : [])));
    expect(env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: '1', CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1', ANTHROPIC_BEDROCK_BASE_URL: 'http://proxy:8080', AWS_REGION: 'us-east-1', AWS_BEARER_TOKEN_BEDROCK: 'run-token', ANTHROPIC_DEFAULT_SONNET_MODEL: 'us.anthropic.sonnet-v1:0' });
    for (const k of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']) expect(env, k).not.toHaveProperty(k);
  });

  it('signs with the AWS test-suite vectors', () => {
    const s = signRequest({ method: 'GET', host: 'example.amazonaws.com', path: '/', region: 'us-east-1', service: 'service', credentials: { accessKeyId: creds.AWS_ACCESS_KEY_ID, secretAccessKey: creds.AWS_SECRET_ACCESS_KEY }, headers: { 'X-Amz-Date': '20150830T123600Z' } });
    expect(s.signature).toBe('5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31');
    const p = signRequest({ method: 'POST', host: 'example.amazonaws.com', path: '/', region: 'us-east-1', service: 'service', credentials: { accessKeyId: creds.AWS_ACCESS_KEY_ID, secretAccessKey: creds.AWS_SECRET_ACCESS_KEY }, headers: { 'X-Amz-Date': '20150830T123600Z', 'Content-Type': 'application/x-www-form-urlencoded' }, body: 'Param1=value1' });
    expect(p.signature).toBe('ff11897932ad3f4e8b18135d722051e5ac45fc38421b1da7b9d196a0fe09473a');
  });

  async function withProxy(extra: Record<string, string>, fn: (call: (path: string, token: string, method?: string) => Promise<Response>, seen: { url?: string; headers: http.IncomingHttpHeaders; body: string }[]) => Promise<void>): Promise<void> {
    const seen: { url?: string; headers: http.IncomingHttpHeaders; body: string }[] = [];
    const upstream = http.createServer((q, res) => {
      let body = '';
      q.on('data', (c) => (body += c));
      q.on('end', () => {
        seen.push({ url: q.url, headers: q.headers, body });
        res.writeHead(200, { 'content-type': 'application/json' }).end('{"ok":true}');
      });
    }).listen(0);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const proxy = spawn(process.execPath, [join(REPO_ROOT, 'docker/proxy/proxy.mjs')], { env: { PATH: process.env.PATH, PROVIDER: 'bedrock', BEDROCK_REGION: 'us-east-1', RUN_TOKEN: TOKEN, UPSTREAM_PROTOCOL: 'http', MODEL_API_HOST: '127.0.0.1', UPSTREAM_PORT: String((upstream.address() as { port: number }).port), PORT: String(port), ...extra }, stdio: 'pipe' });
    try {
      await new Promise((res) => proxy.stdout.once('data', res));
      await fn((path, token, method = 'POST') => fetch(`http://127.0.0.1:${port}${path}`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', 'x-amzn-bedrock-accept': 'application/json', 'x-leak': 'no' }, body: method === 'POST' ? '{"max_tokens":1}' : undefined }), seen);
    } finally {
      proxy.kill();
      upstream.close();
    }
  }
  const TOKEN = 'run-token-0123456789abcdefghij';
  const MODEL = 'us.anthropic.sonnet-v1:0';

  it('the proxy signs each invocation with the AWS credentials it holds and forwards nothing else', async () => {
    await withProxy({ ...creds, AWS_SESSION_TOKEN: 'session-token', BEDROCK_MODELS: MODEL }, async (call, seen) => {
      expect((await call(`/model/${encodeURIComponent(MODEL)}/invoke-with-response-stream`, TOKEN)).status).toBe(200);
      const got = seen[0]!;
      expect(got.url).toBe('/model/us.anthropic.sonnet-v1%3A0/invoke-with-response-stream');
      expect(got.body).toBe('{"max_tokens":1}');
      // The run token and stray headers are gone; the signature is the one AWS would compute for exactly this request.
      expect(got.headers['x-leak']).toBeUndefined();
      expect(String(got.headers.authorization)).not.toContain(TOKEN);
      expect(got.headers['x-amz-security-token']).toBe('session-token');
      const signed = /SignedHeaders=([^,]+)/.exec(String(got.headers.authorization))![1]!.split(';');
      const again = signRequest({ method: 'POST', host: '127.0.0.1', path: got.url!, region: 'us-east-1', service: 'bedrock', body: got.body, credentials: { accessKeyId: creds.AWS_ACCESS_KEY_ID, secretAccessKey: creds.AWS_SECRET_ACCESS_KEY, sessionToken: 'session-token' }, headers: Object.fromEntries(signed.filter((h) => h !== 'host' && h !== 'x-amz-security-token').map((h) => [h, String(got.headers[h])])) });
      expect(signed).toEqual(['accept', 'content-type', 'host', 'x-amz-date', 'x-amz-security-token', 'x-amzn-bedrock-accept']);
      expect(got.headers.authorization).toBe(again.headers.authorization);

      expect((await call(`/model/${encodeURIComponent(MODEL)}/invoke`, 'wrong-token')).status).toBe(401);
      expect((await call(`/model/${encodeURIComponent(MODEL)}/invoke`, creds.AWS_SECRET_ACCESS_KEY)).status).toBe(401);
      expect((await call('/model/anthropic.some-other-model/invoke', TOKEN)).status).toBe(403);
      expect((await call('/guardrail/x/apply', TOKEN)).status).toBe(403);
      expect((await call('/foundation-models', TOKEN, 'GET')).status).toBe(403);
      // Claude Code asks for inference profiles at start: answered here, never forwarded.
      const profiles = await call('/inference-profiles', TOKEN, 'GET');
      expect(await profiles.json()).toEqual({ inferenceProfileSummaries: [] });
      expect(seen.length).toBe(1);
      expect(await (await call('/x', 'wrong-token')).text()).not.toContain(creds.AWS_SECRET_ACCESS_KEY);
    });
  });

  it('the proxy can use a Bedrock API key instead, and refuses to start without a credential', async () => {
    await withProxy({ AWS_BEARER_TOKEN_BEDROCK: 'bedrock-api-key' }, async (call, seen) => {
      expect((await call('/model/any.model/invoke', TOKEN)).status).toBe(200);
      expect(seen[0]!.headers.authorization).toBe('Bearer bedrock-api-key');
    });
    const bad = spawn(process.execPath, [join(REPO_ROOT, 'docker/proxy/proxy.mjs')], { env: { PATH: process.env.PATH, PROVIDER: 'bedrock', BEDROCK_REGION: 'us-east-1', RUN_TOKEN: TOKEN }, stdio: 'pipe' });
    expect(await new Promise((res) => bad.on('exit', res))).toBe(2);
  });
});
