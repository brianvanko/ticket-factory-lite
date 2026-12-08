import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { agentEnv, buildClaudeArgs, CODER_DENIED, CODER_TOOLS, extractJson, HostClaude, modelAuthKind, parseStream, REVIEWER_DENIED, REVIEWER_TOOLS, toResult, type ClaudeRequest } from '../src/claude.js';
import { agentContainerArgs } from '../src/sandbox.js';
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
