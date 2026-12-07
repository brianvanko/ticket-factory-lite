// Copied from ticket-factory (MIT). See NOTICE.md.
export type Fetch = typeof fetch;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}

/**
 * A request that creates something was sent and the answer never arrived, or arrived as a server error. The server may or may not
 * have made the thing. The caller must look for it (by its marker) before it tries again; repeating the request could make two.
 */
export class UnknownOutcomeError extends HttpError {
  constructor(
    readonly method: string,
    readonly path: string,
    detail: string,
  ) {
    super(0, `${method} ${path}: the request may have been made, but its result is unknown (${detail})`);
    this.name = 'UnknownOutcomeError';
  }
}

/**
 * How a request may be repeated.
 *  - `default`: any failure that looks temporary is retried. Right for a read, and for a write that is a check-before-create step.
 *  - `safe-only`: only a failure where nothing reached the server (connection refused, name not found) or the server asked us to
 *    slow down. A timeout or a 5xx on a create is an unknown outcome and throws `UnknownOutcomeError`.
 *  - `never`: no repeat of any kind. Failures where the server may have acted are unknown outcomes.
 */
export type RetryMode = 'default' | 'safe-only' | 'never';

const MAX_WAIT_MS = 60_000;
const NOTHING_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN']);

/** A connection that never opened. Anything else (a timeout, a reset) may have happened after the request went out. */
function nothingWasSent(err: unknown): boolean {
  const code = (err as { cause?: { code?: string } } | undefined)?.cause?.code;
  return code !== undefined && NOTHING_SENT.has(code);
}

/** The wait a Retry-After header asks for, in ms: seconds or an HTTP date. Undefined when there is none. */
function retryAfterMs(res: Response, nowMs: number): number | undefined {
  const raw = res.headers.get('retry-after');
  if (!raw) return undefined;
  const seconds = Number(raw);
  if (Number.isFinite(seconds)) return Math.max(0, seconds) * 1000;
  const at = Date.parse(raw);
  return Number.isNaN(at) ? undefined : Math.max(0, at - nowMs);
}

/**
 * Small JSON client for the tracker and code host APIs. Retries rate limits and server errors a few times. A request that creates
 * something passes `retry: 'safe-only'` so that a retry can never make it twice.
 */
export class JsonApi {
  constructor(
    private readonly name: string,
    private readonly baseUrl: string,
    private readonly headers: Record<string, string>,
    private readonly fetchImpl: Fetch = fetch,
    private readonly retryDelayMs = 1500,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
  ) {}

  async request<T>(method: string, path: string, body?: unknown, opts: { retry?: RetryMode } = {}): Promise<T> {
    const mode = opts.retry ?? 'default';
    let last = '';
    let wait = 0;
    for (let attempt = 0; attempt < 4; attempt++) {
      if (attempt) await this.sleep(wait || this.retryDelayMs * attempt);
      wait = 0;
      let res: Response;
      try {
        res = await this.fetchImpl(this.baseUrl + path, {
          method,
          headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...this.headers },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
        if (mode === 'default' || (mode === 'safe-only' && nothingWasSent(err))) continue;
        throw nothingWasSent(err) ? new HttpError(0, `${this.name} ${method} ${path} failed: ${last}`) : new UnknownOutcomeError(method, path, last);
      }
      const text = await res.text();
      if (res.ok) return (text ? JSON.parse(text) : undefined) as T;
      last = `${res.status} ${text.slice(0, 300)}`;

      // A rate limit means the server did not act, so it is safe to wait and ask again in every mode but `never`.
      const rateLimited = res.status === 429 || (res.status === 403 && (res.headers.has('retry-after') || /rate limit/i.test(text)));
      if (rateLimited && mode !== 'never') {
        const asked = retryAfterMs(res, Date.now());
        if (asked !== undefined && asked > MAX_WAIT_MS) {
          throw new HttpError(res.status, `${this.name} ${method} ${path} is rate limited; it asks us to wait ${Math.ceil(asked / 1000)} s, more than the ${MAX_WAIT_MS / 1000} s the factory waits: ${last}`);
        }
        wait = asked ?? 0;
        continue;
      }
      if (res.status < 500 && res.status !== 429) throw new HttpError(res.status, `${this.name} ${method} ${path} failed: ${last}`);
      if (mode !== 'default') throw new UnknownOutcomeError(method, path, last);
    }
    throw new HttpError(0, `${this.name} ${method} ${path} failed after retries: ${last}`);
  }

  /**
   * Downloads a file. Credentials are sent only to `url` itself, and only when it is on this client's own host; a redirect
   * (Jira sends attachments to a signed media URL) is followed by hand, without credentials, to an https address.
   * A body larger than `maxBytes` is an error.
   */
  async bytes(url: string, maxBytes: number): Promise<Buffer> {
    const own = new URL(this.baseUrl).origin;
    let target = new URL(url);
    if (target.origin !== own) throw new HttpError(0, `${this.name}: refusing to send credentials to ${target.origin}`);
    for (let hop = 0; hop < 4; hop++) {
      const sameHost = target.origin === own;
      if (!sameHost && target.protocol !== 'https:') throw new HttpError(0, `${this.name}: refusing a redirect to ${target.protocol}`);
      const res = await this.fetchImpl(target, { method: 'GET', headers: sameHost ? this.headers : {}, redirect: 'manual', signal: AbortSignal.timeout(60_000) });
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get('location');
        if (!next) throw new HttpError(res.status, `${this.name}: redirect with no location`);
        target = new URL(next, target);
        continue;
      }
      if (!res.ok) throw new HttpError(res.status, `${this.name} GET ${target.pathname} failed: ${res.status}`);
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length > maxBytes) throw new HttpError(0, `${this.name}: file is ${length} bytes, more than ${maxBytes}`);
      const buf = Buffer.from(await res.arrayBuffer());
      if (buf.length > maxBytes) throw new HttpError(0, `${this.name}: file is ${buf.length} bytes, more than ${maxBytes}`);
      return buf;
    }
    throw new HttpError(0, `${this.name}: too many redirects`);
  }

  /** Like `request` with GET, but a 404 is an answer, not an error. */
  async find<T>(path: string): Promise<T | null> {
    try {
      return await this.request<T>('GET', path);
    } catch (err) {
      if (err instanceof HttpError && err.status === 404) return null;
      throw err;
    }
  }

  /**
   * Reads every page of a list endpoint (`per_page` and `page` query style).
   * A list that cannot be read in full is an error, never a short answer: use
   * this for facts that a merge or an approval depends on.
   */
  async paginate<T>(path: string, maxPages = 30): Promise<T[]> {
    const perPage = 100;
    const joiner = path.includes('?') ? '&' : '?';
    const all: T[] = [];
    for (let page = 1; page <= maxPages; page++) {
      const items = await this.request<T[]>('GET', `${path}${joiner}per_page=${perPage}&page=${page}`);
      all.push(...items);
      if (items.length < perPage) return all;
    }
    throw new HttpError(0, `${this.name} GET ${path} has more than ${maxPages * perPage} items; refusing to act on a partial list`);
  }
}
