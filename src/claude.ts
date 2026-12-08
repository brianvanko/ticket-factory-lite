// A thin wrapper around the Claude Code CLI in headless mode. Stream parsing is adapted from ticket-factory
// src/agents/docker-runner.ts (MIT). Flags were checked against `claude --help` 2.1.330 and the CLI reference.
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { run } from './util/exec.js';
import { planeEnv } from './util/plane-env.js';
import { scrub } from './util/scrub.js';

export interface ClaudeRequest {
  /** Sent on stdin, never on the command line. */
  prompt: string;
  cwd: string;
  model: string;
  maxTurns: number;
  timeoutMs: number;
  /** Stop when the CLI's own cost estimate passes this. Supported in print mode (`--max-budget-usd`). */
  maxBudgetUsd?: number;
  /** Tools that run without asking. Anything else that would ask is denied, because nobody answers. */
  allowedTools: string[];
  disallowedTools?: string[];
  /** `acceptEdits` for the coder, `dontAsk` for the reviewer. Never `bypassPermissions`. */
  permissionMode: 'acceptEdits' | 'dontAsk' | 'plan';
  /** Ask for a final answer that matches this JSON Schema (`--json-schema`). */
  jsonSchema?: object;
  appendSystemPrompt?: string;
  /** Extra directories whose `.claude/skills` are loaded and whose files the agent may read. */
  addDirs?: string[];
  /** Synthetic values from the profile, and where its services are, so the agent can run the repository's own commands. */
  env?: Record<string, string>;
  /** In docker mode, mount the working directory read-only. The reviewer sets it. */
  readOnly?: boolean;
  logFile: string;
  signal?: AbortSignal;
}

export interface ClaudeResult {
  ok: boolean;
  exitCode: number;
  timedOut: boolean;
  aborted: boolean;
  /** The CLI's own estimate. Null when the run died before reporting one. */
  costUsd: number | null;
  turns: number;
  durationMs: number;
  /** `success`, `error_max_turns`, `error_max_budget_usd`, `error_during_execution`, or `none` when no result arrived. */
  subtype: string;
  resultText: string;
  structured?: unknown;
  error?: string;
  permissionDenials: number;
}

/** How the orchestrator reaches a model. Tests replace it; the orchestrator holds no model reasoning of its own. */
export interface AgentRunner {
  run(req: ClaudeRequest): Promise<ClaudeResult>;
}

export const CODER_TOOLS = ['Read', 'Edit', 'Write', 'Glob', 'Grep', 'Bash', 'Skill', 'TodoWrite'];
/** Web tools run on the provider's side, outside any network limit. Pushing is the orchestrator's job alone. */
export const CODER_DENIED = [
  'WebSearch', 'WebFetch', 'Bash(git push:*)', 'Bash(git remote:*)', 'Bash(gh:*)',
  // Killing by name reaches every process of that name on the machine, including other runs of the factory. A real
  // onboarding run did exactly that. An agent stops what it started, by process id.
  'Bash(pkill:*)', 'Bash(killall:*)',
];
export const REVIEWER_TOOLS = ['Read', 'Glob', 'Grep'];
export const REVIEWER_DENIED = ['Edit', 'Write', 'NotebookEdit', 'Bash', 'WebSearch', 'WebFetch'];

export function buildClaudeArgs(req: ClaudeRequest): string[] {
  if ((req.permissionMode as string) === 'bypassPermissions') throw new Error('the factory never runs Claude Code with permission checks off');
  const args = [
    '-p',
    '--output-format', 'stream-json',
    '--verbose',
    '--model', req.model,
    '--max-turns', String(req.maxTurns),
    '--permission-mode', req.permissionMode,
    // Nobody is there to answer a prompt: whatever is not allowed is denied and the run goes on.
    '--permission-prompts', 'none',
    '--no-session-persistence',
    '--allowedTools', req.allowedTools.join(','),
  ];
  if (req.disallowedTools?.length) args.push('--disallowedTools', req.disallowedTools.join(','));
  if (req.maxBudgetUsd !== undefined) args.push('--max-budget-usd', req.maxBudgetUsd.toFixed(2));
  if (req.jsonSchema) args.push('--json-schema', JSON.stringify(req.jsonSchema));
  if (req.appendSystemPrompt) args.push('--append-system-prompt', req.appendSystemPrompt);
  for (const d of req.addDirs ?? []) args.push('--add-dir', d);
  return args;
}

const HOST_VARS = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TMPDIR', 'TERM', 'TZ', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];
/**
 * The model credentials Claude Code documents. The agent process needs one of them and gets nothing else: no GitHub token,
 * no Jira token, no variable that is not on these two lists.
 */
export const MODEL_AUTH_VARS = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR',
  'CLAUDE_CODE_USE_BEDROCK', 'AWS_REGION', 'AWS_DEFAULT_REGION', 'AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'AWS_SESSION_TOKEN', 'AWS_BEARER_TOKEN_BEDROCK',
  'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_ROLE_ARN', 'ANTHROPIC_BEDROCK_BASE_URL', 'ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'CLAUDE_CODE_USE_VERTEX', 'ANTHROPIC_VERTEX_PROJECT_ID', 'CLOUD_ML_REGION', 'GOOGLE_APPLICATION_CREDENTIALS',
];

export function agentEnv(host: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  // An empty value is left out: a CI system passes an unset secret as an empty string, and an empty key must not
  // shadow the credential that is set.
  for (const k of [...HOST_VARS, ...MODEL_AUTH_VARS]) if (host[k] !== undefined && host[k] !== '') env[k] = host[k]!;
  return { ...env, CI: '1', CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1', GIT_TERMINAL_PROMPT: '0' };
}

/** Which model access the environment offers, for the run report. A local subscription login shows as `local session`. */
export function modelAuthKind(host: NodeJS.ProcessEnv = process.env): string {
  if (host.CLAUDE_CODE_USE_BEDROCK) return 'Amazon Bedrock';
  if (host.CLAUDE_CODE_USE_VERTEX) return 'Google Vertex AI';
  if (host.ANTHROPIC_AUTH_TOKEN || host.ANTHROPIC_API_KEY) return 'Anthropic API key';
  if (host.CLAUDE_CODE_OAUTH_TOKEN) return 'Claude Code OAuth token';
  return 'local Claude Code session';
}

interface Parsed {
  sawResult: boolean;
  costUsd: number | null;
  turns: number;
  isError: boolean;
  subtype: string;
  resultText: string;
  structured?: unknown;
  errors: string[];
  permissionDenials: number;
}

/** Pulls the final `result` message out of Claude Code's stream-json output. */
export function parseStream(lines: string[]): Parsed {
  const out: Parsed = { sawResult: false, costUsd: null, turns: 0, isError: true, subtype: 'none', resultText: '', errors: [], permissionDenials: 0 };
  for (const line of lines) {
    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (msg.type !== 'result') continue;
    out.sawResult = true;
    out.costUsd = typeof msg.total_cost_usd === 'number' ? msg.total_cost_usd : null;
    out.turns = Number(msg.num_turns ?? 0);
    out.isError = Boolean(msg.is_error);
    out.subtype = typeof msg.subtype === 'string' ? msg.subtype : 'unknown';
    out.resultText = typeof msg.result === 'string' ? msg.result : '';
    if (msg.structured_output !== undefined) out.structured = msg.structured_output;
    out.errors = Array.isArray(msg.errors) ? msg.errors.map(String) : [];
    out.permissionDenials = Array.isArray(msg.permission_denials) ? msg.permission_denials.length : 0;
  }
  return out;
}

export function toResult(parsed: Parsed, exec: { code: number; timedOut: boolean; aborted?: boolean; durationMs: number; stderr: string }, timeoutMs: number): ClaudeResult {
  const aborted = exec.aborted === true;
  // The CLI also exits non-zero when it stops at the turn or budget limit, so the exit code alone is not the verdict:
  // a run succeeded when a result message says so.
  const ok = parsed.sawResult && !parsed.isError && parsed.subtype === 'success' && !exec.timedOut && !aborted;
  let error: string | undefined;
  if (!ok) {
    if (aborted) error = 'cancelled';
    else if (exec.timedOut) error = `timed out after ${Math.round(timeoutMs / 60_000)} minutes`;
    else if (!parsed.sawResult) error = `Claude Code ended without a result message (exit ${exec.code}): ${scrub(exec.stderr.trim().slice(-400)) || 'no output'}`;
    else error = [parsed.subtype, ...parsed.errors, parsed.resultText.slice(0, 300)].filter(Boolean).join(': ');
  }
  return { ok, exitCode: exec.code, timedOut: exec.timedOut, aborted, costUsd: parsed.costUsd, turns: parsed.turns, durationMs: exec.durationMs, subtype: parsed.subtype, resultText: parsed.resultText, structured: parsed.structured, error, permissionDenials: parsed.permissionDenials };
}

/** Collects complete lines from stdout chunks and writes a redacted copy to the log. */
export function lineCollector(logFile: string): { onStdout: (chunk: string) => void; lines: () => string[] } {
  mkdirSync(dirname(logFile), { recursive: true });
  const lines: string[] = [];
  let buffer = '';
  return {
    onStdout: (chunk) => {
      buffer += chunk;
      const parts = buffer.split('\n');
      buffer = parts.pop() ?? '';
      for (const p of parts.filter(Boolean)) {
        lines.push(p);
        appendFileSync(logFile, `${scrub(p)}\n`);
      }
    },
    lines: () => (buffer ? [...lines, buffer] : lines),
  };
}

/** Runs Claude Code as a child process of the orchestrator, with a reduced environment. Not a sandbox: see README, Security. */
export class HostClaude implements AgentRunner {
  constructor(private readonly bin = process.env.FACTORY_CLAUDE_BIN ?? 'claude') {}

  async run(req: ClaudeRequest): Promise<ClaudeResult> {
    const collect = lineCollector(req.logFile);
    // Profile values are screened once more here: nothing credential-shaped reaches the agent through this door.
    const exec = await run(this.bin, buildClaudeArgs(req), { cwd: req.cwd, env: { ...planeEnv(req.env ?? {}, {}), ...agentEnv() }, input: req.prompt, timeoutMs: req.timeoutMs, signal: req.signal, onStdout: collect.onStdout, group: true });
    return toResult(parseStream(collect.lines()), exec, req.timeoutMs);
  }
}

/** Finds a JSON object in free text, for a CLI that does not return `structured_output`. */
export function extractJson(text: string): unknown {
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
  for (const candidate of [text.trim(), fenced?.trim(), text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1)]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      // try the next shape
    }
  }
  return undefined;
}
