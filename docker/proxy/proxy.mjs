// Reverse proxy to the model API for one run. It holds the model credential; the agent container does not.
// A much smaller relative of ticket-factory docker/model-proxy/proxy.mjs (MIT): no ledger, no pricing, one run, then gone.
//  - accepts only this run's random token in place of a credential, and replaces it with the real one;
//  - caps a request body at MAX_BODY_BYTES and the number of forwarded requests at MAX_REQUESTS;
//  - parses every body and refuses anything that would make the provider act on the network or run code for the caller
//    (mcp_servers, server-side tools, URL sources), because that would leave the container's network limit behind. What is
//    forwarded is the parsed body written out again, so the provider reads exactly what was checked;
//  - drops every anthropic-beta value that is not on BETAS.
//
// Two upstreams:
//  - the Anthropic API (the default): forwards only POST /v1/messages, POST /v1/messages/count_tokens and GET /v1/models
//    (anything else: 403), with ANTHROPIC_API_KEY.
//  - Amazon Bedrock (PROVIDER=bedrock): Claude Code, started with CLAUDE_CODE_USE_BEDROCK=1, CLAUDE_CODE_SKIP_BEDROCK_AUTH=1
//    and ANTHROPIC_BEDROCK_BASE_URL pointing here, sends the run token as a bearer token. The proxy forwards only
//    POST /model/<id>/invoke and /invoke-with-response-stream to bedrock-runtime.<BEDROCK_REGION>.amazonaws.com, and only
//    for the ids in BEDROCK_MODELS when that list is given. It drops the caller's headers except content-type, accept and
//    x-amzn-bedrock-*, and authenticates with a Bedrock API key (AWS_BEARER_TOKEN_BEDROCK) or an AWS Signature Version 4
//    made from AWS_ACCESS_KEY_ID, AWS_SECRET_ACCESS_KEY and, for temporary credentials, AWS_SESSION_TOKEN.
// Plain Node, no dependencies. In tests, UPSTREAM_PROTOCOL=http, MODEL_API_HOST and UPSTREAM_PORT point it at a fake upstream.
import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual } from 'node:crypto';

const BEDROCK = process.env.PROVIDER === 'bedrock';
const KEY = process.env.ANTHROPIC_API_KEY ?? '';
const TOKEN = process.env.RUN_TOKEN ?? '';
const REGION = process.env.BEDROCK_REGION ?? '';
const BEARER = process.env.AWS_BEARER_TOKEN_BEDROCK ?? '';
const AWS = { accessKeyId: process.env.AWS_ACCESS_KEY_ID ?? '', secretAccessKey: process.env.AWS_SECRET_ACCESS_KEY ?? '', sessionToken: process.env.AWS_SESSION_TOKEN || undefined };
const MODELS = (process.env.BEDROCK_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
const UPSTREAM = process.env.MODEL_API_HOST ?? (BEDROCK ? `bedrock-runtime.${REGION}.amazonaws.com` : 'api.anthropic.com');
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT ?? 443);
const lib = process.env.UPSTREAM_PROTOCOL === 'http' ? http : https;
const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY = Number(process.env.MAX_BODY_BYTES ?? 32 * 1024 * 1024);
const ALLOWED = [/^POST \/v1\/messages(\?.*)?$/, /^POST \/v1\/messages\/count_tokens(\?.*)?$/, /^GET \/v1\/models(\/[\w.-]+)?(\?.*)?$/];
const INVOKE = /^\/model\/([^/?]+)\/(invoke|invoke-with-response-stream)(\?.*)?$/;
const PROFILES = /^\/inference-profiles(\?.*)?$/;
const MAX_REQUESTS = Number(process.env.MAX_REQUESTS ?? 2000);
// What the pinned Claude Code (2.1.330, docker/agent/Dockerfile) was seen to send with the factory's flags, against a
// recording fake upstream (both providers; the sonnet, opus, haiku, [1m] and opusplan names; with and without
// --json-schema), followed by a few values that change only billing, caching or output shape. Repeat that capture when
// the pin changes. A value that is not here is removed, not forwarded.
const BETAS = new Set([
  'claude-code-20250219', 'interleaved-thinking-2025-05-14', 'context-management-2025-06-27', 'context-1m-2025-08-07',
  'effort-2025-11-24', 'thinking-token-count-2026-05-13', 'thinking-display-updates-2026-08-18', 'per-turn-control-2026-07-01',
  'mid-conversation-tool-changes-2026-07-01', 'advanced-tool-use-2025-11-20', 'tool-search-tool-2025-10-19',
  'token-counting-2024-11-01', 'structured-outputs-2025-12-15', 'extended-cache-ttl-2025-04-11', 'prompt-caching-scope-2026-01-05', 'redact-thinking-2026-02-12',
]);
// The request fields that may be forwarded. mcp_servers and container are absent on purpose.
const FIELDS = new Set(['model', 'messages', 'system', 'tools', 'tool_choice', 'metadata', 'max_tokens', 'thinking', 'stream', 'temperature', 'top_p', 'top_k', 'stop_sequences', 'output_config', 'output_format', 'context_management', 'anthropic_version', 'anthropic_beta']);
const SERVER_TYPE = /^(web_search|web_fetch|code_execution|bash_code_execution|text_editor_code_execution|tool_search_tool(_[a-z0-9]+)*|advisor|mcp_toolset)(_\d{8})?$/;
// Loaded only for Bedrock, so the Anthropic path needs no second file in the container.
const signRequest = BEDROCK ? (await import('./sigv4.mjs')).signRequest : null;

if (TOKEN.length < 24) {
  console.error('the proxy needs a RUN_TOKEN of at least 24 characters');
  process.exit(2);
}
if (!BEDROCK && !KEY) {
  console.error('the proxy needs ANTHROPIC_API_KEY');
  process.exit(2);
}
if (BEDROCK && (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(REGION) || !(BEARER || (AWS.accessKeyId && AWS.secretAccessKey)))) {
  console.error('the Bedrock proxy needs BEDROCK_REGION and either AWS_BEARER_TOKEN_BEDROCK or AWS_ACCESS_KEY_ID with AWS_SECRET_ACCESS_KEY');
  process.exit(2);
}

const same = (a, b) => {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
};
const end = (res, status, message) => {
  // The proxy's own refusals, in `docker logs`: the reason only, never anything the caller sent in full.
  console.error(`refused ${status}: ${message}`);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message } }));
};

/** The Bedrock model id in a request path, decoded; null when the path is not an invoke path or the id is malformed. */
function bedrockTarget(url) {
  const m = INVOKE.exec(url);
  if (!m) return null;
  try {
    return { id: decodeURIComponent(m[1]), action: m[2], query: m[3] ?? '' };
  } catch {
    return null;
  }
}

const betas = (values) => values.map((v) => String(v).trim()).filter((v) => BETAS.has(v));

const isObject = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why a parsed request must not be forwarded, or null. */
function refusal(body) {
  if (!isObject(body)) return 'the request body must be a JSON object';
  const unknown = Object.keys(body).find((k) => !FIELDS.has(k));
  if (unknown !== undefined) return `the request field "${unknown.slice(0, 40)}" is not allowed`;
  // Only tools the caller runs itself. Every typed tool is one the provider defines, and most of those it also runs.
  if (body.tools !== undefined && !(Array.isArray(body.tools) && body.tools.every((t) => isObject(t) && (t.type === undefined || t.type === 'custom')))) return 'only client-side tools are allowed: no server-side or provider-defined tool';
  // Content blocks can name tools too, and can point the provider at a URL to fetch.
  const stack = [body.messages, body.system];
  while (stack.length) {
    const v = stack.pop();
    if (Array.isArray(v)) for (const item of v) stack.push(item);
    if (!isObject(v)) continue;
    if (typeof v.type === 'string' && SERVER_TYPE.test(v.type)) return 'server-side tools are not allowed';
    if (isObject(v.source) && (v.source.type === 'url' || v.source.type === 'file')) return 'a source the provider would fetch is not allowed';
    // What the model passed to a tool, and a tool's schema, are data: any key may appear in them.
    for (const [k, child] of Object.entries(v)) if (k !== 'input' && k !== 'input_schema') stack.push(child);
  }
  return null;
}

let forwarded = 0;

/** Reads the whole body, checks it, and hands `send` the bytes to forward. */
function readChecked(req, res, send) {
  if (req.headers['content-encoding']) return end(res, 415, 'a compressed request body cannot be checked');
  const chunks = [];
  let seen = 0;
  req.on('data', (chunk) => {
    seen += chunk.length;
    if (seen > MAX_BODY) return void req.destroy();
    chunks.push(chunk);
  });
  req.on('end', () => {
    let out;
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const why = refusal(body);
      if (why) return end(res, 400, why);
      if (body.anthropic_beta !== undefined) body.anthropic_beta = betas(Array.isArray(body.anthropic_beta) ? body.anthropic_beta : []);
      out = Buffer.from(JSON.stringify(body));
    } catch {
      return end(res, 400, 'the request body is not JSON this proxy can check');
    }
    if (++forwarded > MAX_REQUESTS) return end(res, 403, 'this run has used up its model requests');
    send(out);
  });
}

function pipeUpstream(res, options, body) {
  const up = lib.request({ host: UPSTREAM, port: UPSTREAM_PORT, ...options }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on('error', () => (res.headersSent ? res.destroy() : end(res, 502, 'the model API could not be reached')));
  up.end(body);
}

/** Bedrock: the signature covers the body, as it is forwarded. */
function forwardBedrock(req, res) {
  // Claude Code lists inference profiles at start. Nothing is forwarded: an empty list, so it uses the ids it was given.
  if (req.method === 'GET' && PROFILES.test(req.url)) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"inferenceProfileSummaries":[]}');
  const target = req.method === 'POST' ? bedrockTarget(req.url) : null;
  if (!target) return end(res, 403, 'this proxy forwards only model invocations');
  if (MODELS.length && !MODELS.includes(target.id)) return end(res, 403, 'that model id is not one the factory is configured to use');
  readChecked(req, res, (body) => {
    // Only what Bedrock needs from the caller. Its authorization (the run token) and every other header are dropped.
    const keep = {};
    for (const [k, v] of Object.entries(req.headers)) if (k === 'content-type' || k === 'accept' || k.startsWith('x-amzn-bedrock-')) keep[k] = String(v);
    // The id goes upstream encoded once (a colon is %3A, a slash in an ARN is %2F); the signature encodes it a second time.
    const path = `/model/${encodeURIComponent(target.id)}/${target.action}${target.query}`;
    const headers = BEARER
      ? { ...keep, host: UPSTREAM, authorization: `Bearer ${BEARER}` }
      : signRequest({ method: 'POST', host: UPSTREAM, path, headers: keep, body, region: REGION, service: 'bedrock', credentials: AWS }).headers;
    headers['content-length'] = String(body.length);
    pipeUpstream(res, { method: 'POST', path, headers }, body);
  });
}

function forwardAnthropic(req, res) {
  if (!ALLOWED.some((re) => re.test(`${req.method} ${req.url}`))) return end(res, 403, 'this proxy forwards only the Messages API');
  const headers = { host: UPSTREAM, 'x-api-key': KEY };
  for (const [k, v] of Object.entries(req.headers)) if (/^(content-type|accept|user-agent|x-app|anthropic-version|anthropic-dangerous-direct-browser-access|x-stainless-[a-z-]+)$/.test(k)) headers[k] = v;
  const beta = betas(String(req.headers['anthropic-beta'] ?? '').split(','));
  if (beta.length) headers['anthropic-beta'] = beta.join(',');
  if (req.method === 'GET') return pipeUpstream(res, { method: 'GET', path: req.url, headers });
  readChecked(req, res, (body) => pipeUpstream(res, { method: 'POST', path: req.url, headers: { ...headers, 'content-length': String(body.length) } }, body));
}

http
  .createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return void res.writeHead(200).end('ok');
    const sent = String(req.headers['x-api-key'] ?? '') || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!same(sent, TOKEN)) return end(res, 401, 'this proxy accepts only the token of its own run');
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return end(res, 413, 'request body too large');
    return BEDROCK ? forwardBedrock(req, res) : forwardAnthropic(req, res);
  })
  .listen(PORT, () => console.log(`model proxy listening on ${PORT}`));
