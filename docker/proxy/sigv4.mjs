// Copied from ticket-factory docker/model-proxy/sigv4.mjs (MIT). See NOTICE.md.
// AWS Signature Version 4, for the model proxy's Bedrock mode. Plain Node, no dependencies, so the proxy container needs no
// package install and no AWS SDK. Checked against the published AWS test-suite vectors in test/sigv4.test.ts.
//
// The proxy holds the AWS credentials, signs each request it forwards, and nothing else ever sees them.
import { createHash, createHmac } from 'node:crypto';

const hex = (data) => createHash('sha256').update(data).digest('hex');
const hmac = (key, data) => createHmac('sha256', key).update(data).digest();

/** RFC 3986 encoding as AWS wants it: everything except A-Z a-z 0-9 - _ . ~ is percent-encoded. */
export function uriEncode(text) {
  return encodeURIComponent(text).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * The canonical URI. Outside S3 each path segment is encoded once more than it is on the wire, so an id such as
 * `us.anthropic.model-v1%3A0` is signed as `us.anthropic.model-v1%253A0`.
 */
export function canonicalUri(path) {
  const p = path.split('?')[0] || '/';
  return p.split('/').map(uriEncode).join('/');
}

/** The query as AWS sorts it: names and values encoded, sorted by name and then value. */
export function canonicalQuery(path) {
  const q = path.includes('?') ? path.slice(path.indexOf('?') + 1) : '';
  if (!q) return '';
  const safeDecode = (s) => {
    try {
      return decodeURIComponent(s.replace(/\+/g, ' '));
    } catch {
      return s;
    }
  };
  return q
    .split('&')
    .filter(Boolean)
    .map((pair) => {
      const i = pair.indexOf('=');
      const name = i < 0 ? pair : pair.slice(0, i);
      const value = i < 0 ? '' : pair.slice(i + 1);
      return [uriEncode(safeDecode(name)), uriEncode(safeDecode(value))];
    })
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

const amzDate = (now) => now.toISOString().replace(/[:-]|\.\d{3}/g, '');

/**
 * Signs one request.
 * @param {{
 *   method: string, host: string, path: string, headers?: Record<string, string>, body?: Buffer | string,
 *   region: string, service: string, now?: Date,
 *   credentials: { accessKeyId: string, secretAccessKey: string, sessionToken?: string },
 * }} input `path` is the path as sent on the wire, with its query. `headers` are the headers to sign besides host,
 *   x-amz-date and x-amz-security-token, which are added here. A caller-supplied x-amz-date is kept.
 * @returns the headers to send (every signed header plus authorization), the signature and the intermediate strings.
 */
export function signRequest(input) {
  const { method, host, path, region, service, credentials } = input;
  const now = input.now ?? new Date();
  const headers = {};
  for (const [k, v] of Object.entries(input.headers ?? {})) headers[k.toLowerCase()] = String(v);
  headers.host = host;
  headers['x-amz-date'] ??= amzDate(now);
  const stamp = headers['x-amz-date'];
  const date = stamp.slice(0, 8);
  if (credentials.sessionToken) headers['x-amz-security-token'] = credentials.sessionToken;

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n].trim().replace(/\s+/g, ' ')}\n`).join('');
  const signedHeaders = names.join(';');
  const payloadHash = hex(input.body ?? '');
  const canonicalRequest = [method.toUpperCase(), canonicalUri(path), canonicalQuery(path), canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${date}/${region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', stamp, scope, hex(canonicalRequest)].join('\n');
  const signingKey = hmac(hmac(hmac(hmac(`AWS4${credentials.secretAccessKey}`, date), region), service), 'aws4_request');
  const signature = createHmac('sha256', signingKey).update(stringToSign).digest('hex');
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, signature, canonicalRequest, stringToSign, signedHeaders };
}
