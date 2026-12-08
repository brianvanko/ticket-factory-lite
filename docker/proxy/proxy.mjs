// Reverse proxy to the model API for one run. It holds the model credential; the agent container does not.
// A much smaller relative of ticket-factory docker/model-proxy/proxy.mjs (MIT): no ledger, no pricing, one run, then gone.
//  - accepts only this run's random token in place of a credential, and replaces it with the real one;
//  - caps a request body at MAX_BODY_BYTES.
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

const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const end = (res, status, message) => {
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

/** Bedrock: the whole body is read first, because the signature covers it. */
function forwardBedrock(req, res) {
  // Claude Code lists inference profiles at start. Nothing is forwarded: an empty list, so it uses the ids it was given.
  if (req.method === 'GET' && PROFILES.test(req.url)) return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"inferenceProfileSummaries":[]}');
  const target = req.method === 'POST' ? bedrockTarget(req.url) : null;
  if (!target) return end(res, 403, 'this proxy forwards only model invocations');
  if (MODELS.length && !MODELS.includes(target.id)) return end(res, 403, 'that model id is not one the factory is configured to use');
  const chunks = [];
  let seen = 0;
  req.on('data', (chunk) => {
    seen += chunk.length;
    if (seen > MAX_BODY) return void req.destroy();
    chunks.push(chunk);
  });
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    // Only what Bedrock needs from the caller. Its authorization (the run token) and every other header are dropped.
    const keep = {};
    for (const [k, v] of Object.entries(req.headers)) if (k === 'content-type' || k === 'accept' || k.startsWith('x-amzn-bedrock-')) keep[k] = String(v);
    // The id goes upstream encoded once (a colon is %3A, a slash in an ARN is %2F); the signature encodes it a second time.
    const path = `/model/${encodeURIComponent(target.id)}/${target.action}${target.query}`;
    const headers = BEARER
      ? { ...keep, host: UPSTREAM, authorization: `Bearer ${BEARER}` }
      : signRequest({ method: 'POST', host: UPSTREAM, path, headers: keep, body, region: REGION, service: 'bedrock', credentials: AWS }).headers;
    headers['content-length'] = String(body.length);
    const up = lib.request({ host: UPSTREAM, port: UPSTREAM_PORT, method: 'POST', path, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('error', () => (res.headersSent ? res.destroy() : end(res, 502, 'the model API could not be reached')));
    up.end(body);
  });
}

function forwardAnthropic(req, res) {
  if (!ALLOWED.some((re) => re.test(`${req.method} ${req.url}`))) return end(res, 403, 'this proxy forwards only the Messages API');
  const headers = { ...req.headers, host: UPSTREAM, 'x-api-key': KEY };
  delete headers.authorization;
  delete headers.connection;
  delete headers['proxy-authorization'];
  const up = lib.request({ host: UPSTREAM, port: UPSTREAM_PORT, method: req.method, path: req.url, headers }, (r) => {
    res.writeHead(r.statusCode ?? 502, r.headers);
    r.pipe(res);
  });
  up.on('error', () => (res.headersSent ? res.destroy() : end(res, 502, 'the model API could not be reached')));
  let seen = 0;
  req.on('data', (chunk) => {
    seen += chunk.length;
    if (seen > MAX_BODY) {
      up.destroy();
      req.destroy();
    }
  });
  req.pipe(up);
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
