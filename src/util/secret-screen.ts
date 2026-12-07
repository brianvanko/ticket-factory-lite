// Copied from ticket-factory (MIT). See NOTICE.md.
/**
 * A screen for credential-shaped strings in text an agent wrote. Used on the lines a patch adds, and on the text of security
 * findings, so a real key an agent met (or made up in the shape of one) never lands in a branch, a log or a ticket.
 *
 * It reports the KIND of secret and never the text that matched: the result goes to logs and pull request comments.
 * Removed lines are never screened (a patch that deletes a secret is fine). Markers the factory's own fixtures use, and obvious
 * placeholders, do not trip it.
 */

export interface SecretHit {
  kind: string;
}

/** Words that make a candidate a placeholder. Checked against the matched value only, never the whole line. */
const PLACEHOLDER = /(factory-test|synthetic-test-secret-not-real|example\.invalid|sandbox-placeholder-not-a-key|placeholder|not-a-key|not-real|changeme|change-me|example|dummy|fake|redacted|your[-_]?(key|token|secret|password)|xxxx)/i;
/** A value that is a reference to a secret held elsewhere, not the secret. */
const REFERENCE = /(\$\{|\$\(|\{\{|<[^>]+>|%s|%\(|process\.env|os\.environ|getenv|secrets\.|\$[A-Z_]{3,})/;

const entropy = (s: string): number => {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
};

/** Whole values that are the usual stand-ins for a password. */
const STAND_IN = /^(password|passwd|pass|pw|secret|test|testing|admin|root|user|postgres|postgresql|database|db|local|localhost|development|dev)$/i;

const isPlaceholder = (v: string): boolean => PLACEHOLDER.test(v) || STAND_IN.test(v) || REFERENCE.test(v) || v.length <= 3 || /^(.)\1+$/.test(v) || /^x+$/i.test(v);

interface Rule {
  kind: string;
  re: RegExp;
  /** Which part of the match is the value to judge. 0 is the whole match. */
  group?: number;
  /** Extra test on the value; true means it really is credential-shaped. */
  accept?: (value: string) => boolean;
  /** Test the value for placeholders. Off for shapes that are never a placeholder. */
  placeholders?: boolean;
}

const RULES: Rule[] = [
  { kind: 'a private key', re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY(?: BLOCK)?-----/ },
  { kind: 'an AWS access key id', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, placeholders: true },
  { kind: 'a GitHub token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/, placeholders: true },
  { kind: 'an Anthropic or OpenAI style key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/, placeholders: true, accept: (v) => v.length >= 24 },
  { kind: 'a Stripe style key', re: /\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{16,}\b/, placeholders: true },
  {
    kind: 'a bearer token',
    re: /\bBearer\s+([A-Za-z0-9._~+/=-]{24,})/,
    group: 1,
    placeholders: true,
    accept: (v) => entropy(v) >= 3.5 && /[A-Za-z]/.test(v) && /[0-9]/.test(v),
  },
  { kind: 'a Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}\b/, placeholders: true },
  { kind: 'a JWT', re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/, placeholders: true },
  {
    kind: 'a password in a database URL',
    re: /\b(?:postgres(?:ql)?|mysql|mariadb|mongodb(?:\+srv)?|redis|rediss|amqps?):\/\/[^\s:@/'"`]+:([^\s@/'"`]+)@/i,
    group: 1,
    placeholders: true,
  },
  {
    kind: 'a secret assigned to a long literal',
    // No leading word boundary: an underscore is a word character, so `\b` would not see `token` in `GITHUB_TOKEN` or `secret` in
    // `clientSecret`. The name must still be followed directly by `:` or `=`, so `tokenizer = ...` and `secretsList.map` are left alone.
    re: /(?:password|passwd|secret|secret[_-]?key|token|api[_-]?key|apikey|auth[_-]?token|access[_-]?key|private[_-]?key)["']?\s*[:=]\s*["'`]([^"'`\s]{20,})["'`]/i,
    group: 1,
    placeholders: true,
    // A long literal with the spread of characters a real secret has, not a word or a path.
    accept: (v) => entropy(v) >= 3.5 && /[A-Za-z]/.test(v) && /[0-9]/.test(v) && !/[/\\]/.test(v.slice(0, 2)),
  },
];

/** The kinds of credential-shaped string in one piece of text. Never the text itself. */
export function findSecrets(text: string): SecretHit[] {
  const kinds = new Set<string>();
  for (const rule of RULES) {
    const re = new RegExp(rule.re.source, rule.re.flags.includes('g') ? rule.re.flags : `${rule.re.flags}g`);
    for (const m of text.matchAll(re)) {
      const value = m[rule.group ?? 0] ?? '';
      if (rule.placeholders && isPlaceholder(value)) continue;
      if (rule.accept && !rule.accept(value)) continue;
      kinds.add(rule.kind);
    }
  }
  return [...kinds].map((kind) => ({ kind }));
}

export interface AddedSecret {
  path: string;
  kind: string;
}

/**
 * Screens the lines a unified diff adds. `diff` is git's own output for the applied patch (`git diff --cached -U0`), so the file
 * names are the real ones. Context and removed lines are ignored.
 */
export function screenAddedLines(diff: string): AddedSecret[] {
  const out: AddedSecret[] = [];
  const seen = new Set<string>();
  let path = '';
  // A file header is only a header before the first hunk of a file. Inside a hunk every line that starts with `+` is added text,
  // even one that reads `+++ ...` because the added text itself begins with `++ `.
  let inHunk = false;
  for (const line of diff.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      path = '';
      continue;
    }
    if (!inHunk) {
      if (line.startsWith('+++ ')) path = line.slice(4).replace(/^b\//, '');
      else if (line.startsWith('@@')) inHunk = true;
      continue;
    }
    if (line.startsWith('@@') || !line.startsWith('+')) continue;
    for (const hit of findSecrets(line.slice(1))) {
      const key = `${path}\0${hit.kind}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ path, kind: hit.kind });
    }
  }
  return out;
}

/** The sentence a rejected patch gets. It names the file and the kind, never the matched text. */
export const secretRejection = (s: AddedSecret): string => `${s.path}: the patch adds what looks like ${s.kind}. Remove it (read it from the environment instead). The text is not repeated here.`;
