// Reverse proxy to the model API for one run. It holds the API key; the agent container does not.
// A much smaller relative of ticket-factory docker/model-proxy/proxy.mjs (MIT): no ledger, no pricing, one run, then gone.
//  - forwards only POST /v1/messages, POST /v1/messages/count_tokens and GET /v1/models (anything else: 403);
//  - accepts only this run's random token in place of a key, and replaces it with the real key;
//  - caps a request body at MAX_BODY_BYTES.
// Plain Node, no dependencies. In tests, UPSTREAM_PROTOCOL=http, MODEL_API_HOST and UPSTREAM_PORT point it at a fake upstream.
import http from 'node:http';
import https from 'node:https';
import { timingSafeEqual } from 'node:crypto';

const KEY = process.env.ANTHROPIC_API_KEY ?? '';
const TOKEN = process.env.RUN_TOKEN ?? '';
const UPSTREAM = process.env.MODEL_API_HOST ?? 'api.anthropic.com';
const UPSTREAM_PORT = Number(process.env.UPSTREAM_PORT ?? 443);
const lib = process.env.UPSTREAM_PROTOCOL === 'http' ? http : https;
const PORT = Number(process.env.PORT ?? 8080);
const MAX_BODY = Number(process.env.MAX_BODY_BYTES ?? 32 * 1024 * 1024);
const ALLOWED = [/^POST \/v1\/messages(\?.*)?$/, /^POST \/v1\/messages\/count_tokens(\?.*)?$/, /^GET \/v1\/models(\/[\w.-]+)?(\?.*)?$/];

if (!KEY || TOKEN.length < 24) {
  console.error('the proxy needs ANTHROPIC_API_KEY and a RUN_TOKEN of at least 24 characters');
  process.exit(2);
}

const same = (a, b) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));
const end = (res, status, message) => {
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ type: 'error', error: { type: 'proxy_error', message } }));
};

http
  .createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/healthz') return void res.writeHead(200).end('ok');
    const sent = String(req.headers['x-api-key'] ?? '') || String(req.headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    if (!same(sent, TOKEN)) return end(res, 401, 'this proxy accepts only the token of its own run');
    if (!ALLOWED.some((re) => re.test(`${req.method} ${req.url}`))) return end(res, 403, 'this proxy forwards only the Messages API');
    if (Number(req.headers['content-length'] ?? 0) > MAX_BODY) return end(res, 413, 'request body too large');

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
  })
  .listen(PORT, () => console.log(`model proxy listening on ${PORT}`));
