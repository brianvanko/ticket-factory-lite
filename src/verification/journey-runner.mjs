// Runs journey files (JSON) against one running application and prints one JSON line.
// Adapted from ticket-factory verification/runner/journey.mjs (MIT). A journey is data: HTTP steps (`path`) and browser
// steps (`open`, `click`, `fill`), each with expectations. Browser steps drive a headless Chromium through Playwright and
// share one page per journey. There is no step kind that runs script in the page or on the host.
//
//   node journey-runner.mjs <cases-dir>
//   BASE_URL       where the application answers
//   CAPTURE_DIR    write screenshots, video, trace, console and network logs here. Never set for hidden cases.
//   OPENAPI_FILE   validate HTTP responses against this OpenAPI document (JSON, or YAML when `yaml` is installed)
import { appendFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { validateResponse } from './openapi.mjs';

const dir = process.argv[2];
const BASE = (process.env.BASE_URL ?? '').replace(/\/$/, '');
const captures = process.env.CAPTURE_DIR ?? '';
const WAIT = Number(process.env.STEP_TIMEOUT_MS || 15000);
if (captures) mkdirSync(captures, { recursive: true });

let openapi = null;
let openapiProblem = '';
if (process.env.OPENAPI_FILE) {
  try {
    const text = readFileSync(process.env.OPENAPI_FILE, 'utf8');
    openapi = /\.ya?ml$/.test(process.env.OPENAPI_FILE) ? (await import('yaml')).parse(text) : JSON.parse(text);
  } catch (err) {
    openapiProblem = `the OpenAPI document could not be read: ${String(err?.message ?? err).slice(0, 120)}`;
  }
}

const dig = (value, path) => path.split('.').reduce((v, key) => (v == null ? undefined : v[key]), value);
const short = (err) => String(err?.message ?? err).split('\n')[0].slice(0, 200);
const errored = (message) => Object.assign(new Error(message), { errored: true });
/** `{{name}}` is replaced by a value an earlier step saved, for example a token from a sign-in with test credentials. */
const fill = (text, vars) => text.replace(/\{\{([A-Za-z_][A-Za-z0-9_]*)\}\}/g, (all, name) => (name in vars ? String(vars[name]) : all));

/** A gateway answering for an application that is down, not the application answering. */
const GATEWAY = new Set([502, 503, 504]);

async function httpStep(step, state) {
  if (!BASE) throw errored('no BASE_URL: the application address is not configured');
  const failures = [];
  const method = step.method ?? 'GET';
  const path = fill(step.path, state.vars);
  const where = `${method} ${path}`;
  let res, body;
  try {
    const headers = Object.fromEntries(Object.entries(step.headers ?? {}).map(([k, v]) => [k, fill(String(v), state.vars)]));
    if (step.body !== undefined && !Object.keys(headers).some((h) => h.toLowerCase() === 'content-type')) headers['content-type'] = 'application/json';
    res = await fetch(BASE + path, {
      method,
      headers,
      body: step.body === undefined ? undefined : fill(JSON.stringify(step.body), state.vars),
      signal: AbortSignal.timeout(20000),
      redirect: 'manual',
    });
    body = await res.text();
  } catch (err) {
    // A timeout or refused connection says nothing about the application's behaviour: the journey could not run.
    throw errored(`${where} could not be sent: ${err.cause?.code ?? err.message}`);
  }
  const e = step.expect ?? {};
  if (GATEWAY.has(res.status) && e.status !== res.status) throw errored(`${where}: the gateway answered ${res.status}, so the application did not respond`);
  if (e.status !== undefined && res.status !== e.status) failures.push(`${where}: status ${res.status}, expected ${e.status}`);
  for (const text of e.bodyContains ?? []) if (!body.includes(text)) failures.push(`${where}: body does not contain ${JSON.stringify(text)}`);
  for (const text of e.bodyNotContains ?? []) if (body.includes(text)) failures.push(`${where}: body contains ${JSON.stringify(text)}`);
  let parsed;
  if (e.json || e.jsonAbsent || step.save) {
    try {
      parsed = JSON.parse(body);
    } catch {
      failures.push(`${where}: body is not JSON`);
    }
    if (parsed !== undefined) {
      for (const [p, expected] of Object.entries(e.json ?? {})) {
        const actual = dig(parsed, p);
        if (JSON.stringify(actual) !== JSON.stringify(expected)) failures.push(`${where}: ${p} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`);
      }
      for (const p of e.jsonAbsent ?? []) if (dig(parsed, p) !== undefined) failures.push(`${where}: ${p} is present, expected it to be absent`);
      for (const [name, p] of Object.entries(step.save ?? {})) {
        const value = dig(parsed, p);
        if (value === undefined) failures.push(`${where}: nothing to save at ${p}`);
        else state.vars[name] = value;
      }
    }
  }
  if (e.openapi === true && !openapi) throw errored(openapiProblem || `${where}: the step asks for OpenAPI validation but the profile names no OpenAPI document`);
  if (openapi && e.openapi !== false) {
    const v = validateResponse(openapi, method, path, res.status, body);
    if (e.openapi === true && !v.checked) failures.push(`${where}: the OpenAPI document does not describe this request, so it could not be validated`);
    failures.push(...v.errors);
    if (v.checked) state.contractChecked++;
  }
  if (captures) appendFileSync(join(captures, `${state.stem}.network.log`), `${method} ${path} -> ${res.status}\n`);
  return failures;
}

let browserPromise = null;
function browser() {
  browserPromise ??= import('playwright-core').then(
    ({ chromium }) => chromium.launch({ args: ['--no-sandbox', '--disable-dev-shm-usage', '--disable-gpu'] }),
    () => {
      throw new Error('playwright-core is not installed');
    },
  );
  return browserPromise;
}

function locate(page, by) {
  if (by.role) return page.getByRole(by.role, by.name ? { name: by.name } : {});
  if (by.label) return page.getByLabel(by.label);
  if (by.testId) return page.getByTestId(by.testId);
  if (by.text) return page.getByText(by.text);
  return page.locator(by.css);
}
const describe = (by) => (by.role ? `${by.role} ${JSON.stringify(by.name ?? '')}` : JSON.stringify(by.label ?? by.testId ?? by.text ?? by.css));

/** Failures that say nothing about the application: refused or reset connections, a crashed page, a dead browser. */
const INFRA = /net::ERR_(CONNECTION_|NAME_NOT_RESOLVED|EMPTY_RESPONSE|TIMED_OUT|NETWORK_|INTERNET_DISCONNECTED|ADDRESS_|SOCKET_|PROXY_|TUNNEL_)|page crashed|has been closed|browser has disconnected|Target (page, context or browser )?closed|Protocol error/i;

async function browserStep(step, state) {
  if (!BASE) throw errored('no BASE_URL: the application address is not configured');
  if (!state.page) {
    // A browser that will not start says nothing about the application: the journey is errored, not failed.
    const context = await browser().then(
      (b) => b.newContext({ baseURL: BASE, viewport: { width: 1280, height: 720 }, ...(captures ? { recordVideo: { dir: join(captures, `.video-${state.stem}`), size: { width: 1280, height: 720 } } } : {}) }),
      (err) => {
        throw errored(`the browser could not start: ${short(err)}`);
      },
    );
    state.context = context;
    if (captures) await context.tracing.start({ screenshots: true, snapshots: true }).catch(() => {});
    state.page = await context.newPage();
    state.page.setDefaultTimeout(WAIT);
    const note = (file, line) => captures && appendFileSync(join(captures, `${state.stem}.${file}.log`), `${line}\n`);
    state.page.on('pageerror', (err) => {
      state.pageErrors.push(short(err));
      note('console', `[pageerror] ${short(err)}`);
    });
    // Seen, not judged: a console error or a failed request during a journey is reported with the evidence.
    state.page.on('console', (m) => {
      note('console', `[${m.type()}] ${m.text().slice(0, 500)}`);
      if (m.type() === 'error' && state.observed.length < 20) state.observed.push(`console error: ${m.text().slice(0, 160)}`);
    });
    state.page.on('requestfailed', (r) => {
      // A request cancelled because the page moved on is normal; it says nothing about the application.
      if (/ERR_ABORTED/.test(r.failure()?.errorText ?? '')) return;
      const u = new URL(r.url());
      note('network', `FAILED ${r.method()} ${u.host}${u.pathname} (${r.failure()?.errorText ?? 'unknown'})`);
      if (state.observed.length < 20) state.observed.push(`request failed: ${u.host}${u.pathname.slice(0, 60)} (${r.failure()?.errorText ?? 'unknown'})`);
    });
    state.page.on('response', (r) => {
      if (r.status() < 400 || /favicon/.test(r.url())) return;
      note('network', `${r.status()} ${r.request().method()} ${new URL(r.url()).pathname}`);
      if (state.observed.length < 20) state.observed.push(`HTTP ${r.status()} ${new URL(r.url()).pathname}`);
    });
  }
  const page = state.page;
  const failures = [];
  let where;
  try {
    if (step.open !== undefined) {
      where = `open ${step.open}`;
      const res = await page.goto(BASE + fill(step.open, state.vars), { waitUntil: 'load' });
      const want = step.expect?.status;
      if (res && GATEWAY.has(res.status()) && want !== res.status()) throw errored(`${where}: the gateway answered ${res.status()}, so the application did not respond`);
      if (want !== undefined && res?.status() !== want) failures.push(`${where}: status ${res?.status()}, expected ${want}`);
    } else if (step.click) {
      where = `click ${describe(step.click)}`;
      await locate(page, step.click).first().click();
    } else {
      where = `fill ${describe(step.fill)}`;
      await locate(page, step.fill).first().fill(fill(step.fill.value, state.vars));
      if (step.fill.press) await page.keyboard.press(step.fill.press);
    }
  } catch (err) {
    if (err?.errored) throw err;
    const text = String(err?.message ?? err);
    // A navigation that times out or is refused is the environment. A click or fill that times out means the element is
    // not there, which is an observation about the page and stays a failure.
    if (INFRA.test(text) || (step.open !== undefined && /Timeout|net::ERR_/.test(text))) throw errored(`${where} could not run: ${short(err)}`);
    return [`${where} failed: ${short(err)}`];
  }
  const e = step.expect ?? {};
  const settle = async (wait, onFailure) => {
    try {
      await wait();
    } catch (err) {
      if (INFRA.test(String(err?.message ?? err))) throw errored(`${where}: could not check the expectation: ${short(err)}`);
      failures.push(onFailure());
    }
  };
  if (e.urlPath !== undefined) await settle(() => page.waitForURL((url) => url.pathname === e.urlPath), () => `${where}: page is at ${new URL(page.url()).pathname}, expected ${e.urlPath}`);
  for (const text of e.visible ?? []) {
    await settle(() => page.getByText(text).filter({ visible: true }).first().waitFor({ state: 'visible' }), () => `${where}: ${JSON.stringify(text)} is not visible on the page`);
  }
  for (const text of e.notVisible ?? []) {
    // A count that cannot be taken is not a count of zero: "absent" must be observed, not assumed from a dead page.
    let n;
    try {
      n = await page.getByText(text).filter({ visible: true }).count();
    } catch (err) {
      throw errored(`${where}: could not check that ${JSON.stringify(text)} is absent: ${short(err)}`);
    }
    if (n > 0) failures.push(`${where}: ${JSON.stringify(text)} is visible on the page`);
  }
  return failures;
}

const results = [];
let files = [];
try {
  files = readdirSync(dir).filter((f) => f.endsWith('.json')).sort();
} catch {
  files = [];
}
for (const file of files) {
  const failures = [];
  const state = { stem: file.replace(/\.json$/, ''), page: null, context: null, pageErrors: [], observed: [], vars: {}, shots: 0, contractChecked: 0 };
  const evidence = [];
  let name = file;
  let wasErrored = false;
  try {
    const journey = JSON.parse(readFileSync(join(dir, file), 'utf8'));
    name = journey.name ?? file;
    for (const step of journey.steps ?? []) {
      const isHttp = step.path !== undefined;
      const failed = isHttp ? await httpStep(step, state) : await browserStep(step, state);
      failures.push(...failed);
      if (captures && state.page && !isHttp && state.shots < 12) {
        // One picture per browser step, whether it passed or not. A screenshot never changes a result.
        const shot = `${state.stem}-${String(++state.shots).padStart(2, '0')}.jpg`;
        await state.page.screenshot({ type: 'jpeg', quality: 60, path: join(captures, shot) }).then(() => evidence.push(shot), () => {});
      }
      // A browser journey is a sequence: later steps make no sense once one has failed.
      if (failed.length && !isHttp) break;
    }
    if (!journey.steps?.length) failures.push('journey has no steps');
    for (const err of state.pageErrors) failures.push(`uncaught error in the page: ${err}`);
  } catch (err) {
    wasErrored = true;
    failures.push(`could not run journey: ${short(err)}`);
  }
  if (captures && state.page && failures.length) {
    const shot = `${state.stem}-failed-full-page.jpg`;
    await state.page.screenshot({ fullPage: true, type: 'jpeg', quality: 60, path: join(captures, shot) }).then(() => evidence.push(shot), () => {});
  }
  if (captures && state.context) {
    // Video and trace are for a human reviewer; failing to write them never changes a result.
    const stem = state.stem;
    await state.context.tracing.stop({ path: join(captures, `${stem}.trace.zip`) }).then(() => evidence.push(`${stem}.trace.zip`), () => {});
    const clip = state.page?.video();
    await state.context.close().catch(() => {});
    await clip?.saveAs(join(captures, `${stem}.webm`)).then(() => evidence.push(`${stem}.webm`), () => {});
    await rm(join(captures, `.video-${stem}`), { recursive: true, force: true }).catch(() => {});
  } else await state.context?.close().catch(() => {});
  if (captures) {
    for (const log of ['console', 'network']) {
      try {
        readFileSync(join(captures, `${state.stem}.${log}.log`));
        evidence.push(`${state.stem}.${log}.log`);
      } catch {
        // no such log for this journey
      }
    }
  }
  results.push({ file, name, passed: failures.length === 0, failures, browser: state.page !== null, errored: wasErrored, evidence, observed: [...new Set(state.observed)], contractChecked: state.contractChecked });
}
if (browserPromise) await browserPromise.then((b) => b.close(), () => {});
const line = JSON.stringify({ journeyResults: results });
if (process.env.RESULT_FILE) writeFileSync(process.env.RESULT_FILE, line);
console.log(line);
