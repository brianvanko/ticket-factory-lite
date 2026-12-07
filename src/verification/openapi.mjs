// Checks an HTTP response against an OpenAPI 3 document. Plain JavaScript so the journey runner can load it in a container.
import Ajv from 'ajv';

const ajv = new Ajv({ strict: false, allErrors: true, validateFormats: false });

/** The operation a request belongs to: `/orders/42` matches the template `/orders/{id}`. A literal path wins over a template. */
export function findOperation(spec, method, path) {
  const clean = path.split('?')[0].replace(/\/+$/, '') || '/';
  const m = method.toLowerCase();
  let best = null;
  for (const [template, item] of Object.entries(spec?.paths ?? {})) {
    if (!item?.[m]) continue;
    const t = template.replace(/\/+$/, '') || '/';
    const re = new RegExp(`^${t.split('/').map((seg) => (/^\{[^}]+\}$/.test(seg) ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/')}$`);
    if (!re.test(clean)) continue;
    const params = (t.match(/\{/g) ?? []).length;
    if (!best || params < best.params) best = { template, operation: item[m], params };
  }
  return best;
}

/** Inlines `#/...` references. A reference that points back into itself becomes "anything", so validation always ends. */
export function deref(spec, node, stack = []) {
  if (Array.isArray(node)) return node.map((n) => deref(spec, n, stack));
  if (!node || typeof node !== 'object') return node;
  if (typeof node.$ref === 'string') {
    if (!node.$ref.startsWith('#/') || stack.includes(node.$ref) || stack.length > 40) return {};
    const target = node.$ref.slice(2).split('/').reduce((v, key) => (v == null ? undefined : v[key.replace(/~1/g, '/').replace(/~0/g, '~')]), spec);
    return target === undefined ? {} : deref(spec, target, [...stack, node.$ref]);
  }
  const out = {};
  for (const [k, v] of Object.entries(node)) out[k] = deref(spec, v, stack);
  // OpenAPI 3.0 writes "may be null" as nullable: true.
  if (out.nullable === true) {
    delete out.nullable;
    return { anyOf: [out, { type: 'null' }] };
  }
  return out;
}

/**
 * `checked` is false when the document says nothing about this request (no such path, or no JSON schema for the status):
 * that is not a pass and not a failure. An undocumented status code on a documented operation is a failure.
 */
export function validateResponse(spec, method, path, status, bodyText) {
  const found = findOperation(spec, method, path);
  if (!found) return { checked: false, errors: [] };
  const responses = found.operation.responses ?? {};
  const response = responses[String(status)] ?? responses[`${String(status)[0]}XX`] ?? responses.default;
  const where = `${method.toUpperCase()} ${found.template}`;
  if (!response) return { checked: true, errors: [`${where}: status ${status} is not documented in the OpenAPI document`] };
  const resolved = deref(spec, response);
  const content = resolved.content ?? {};
  const schema = (content['application/json'] ?? Object.entries(content).find(([type]) => /json/.test(type))?.[1])?.schema;
  if (!schema) return { checked: false, errors: [] };
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return { checked: true, errors: [`${where}: the response is not JSON but the OpenAPI document describes a JSON body`] };
  }
  const validate = ajv.compile(schema);
  if (validate(body)) return { checked: true, errors: [] };
  return { checked: true, errors: (validate.errors ?? []).slice(0, 5).map((e) => `${where}: response${e.instancePath || ''} ${e.message}`) };
}
