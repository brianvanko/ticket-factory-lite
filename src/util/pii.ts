// Copied from ticket-factory (MIT). See NOTICE.md.
/**
 * The owner's rule: no email addresses in anything the factory sends out. Customer contact data is personal data, and the
 * product holds a lot of it. Text on its way to a pull request or a tracker comment passes through here, so that a stray
 * address in a test fixture, a log line or an agent's own words never reaches a place others can read.
 *
 * This is a last line of defence at the edge, not a license to put addresses anywhere else: the agents are also told not to
 * write them, and the seed data has none.
 *
 * The scan is linear. A regex with nested repetition took tens of seconds on a crafted 100 KB string, and this code runs on
 * text an agent or a ticket controls. Each at sign is looked at once, and the characters around it belong to no other at sign,
 * so the whole scan reads each character a bounded number of times.
 */

export const REDACTED_EMAIL = '[email removed]';

/** Character classes as lookup tables, because this runs over every character of text that can be a megabyte long. */
function table(member: (c: number) => boolean): Uint8Array {
  const t = new Uint8Array(128);
  for (let c = 0; c < 128; c++) t[c] = member(c) ? 1 : 0;
  return t;
}
const isAlpha = (c: number): boolean => (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
const isDigit = (c: number): boolean => c >= 48 && c <= 57;
const DOT = 46;

/** Local part: letters, digits and the punctuation RFC 5322 allows without quotes. */
const LOCAL = table((c) => isAlpha(c) || isDigit(c) || "._%+-!#$&'*/=?^{|}~".includes(String.fromCharCode(c)));
const WORD = table((c) => isAlpha(c) || isDigit(c) || c === 95);
const LETTER = table(isAlpha);
const DOMAIN = table((c) => isAlpha(c) || isDigit(c) || c === DOT || c === 45);

/**
 * Finds the addresses in `text`, in order, as [start, end) pairs flattened into one array. With `firstOnly` it stops at the
 * first one. A character past the end of the text or outside ASCII is in no class (charCodeAt gives NaN or a large code).
 */
function scan(text: string, firstOnly: boolean): number[] {
  const spans: number[] = [];
  const n = text.length;
  let from = 0;
  let floor = 0; // where the previous match ended: text already replaced cannot be part of another address
  for (;;) {
    const at = text.indexOf('@', from);
    if (at < 0) return spans;
    from = at + 1;

    // The domain must start with a domain character, and the local part must end with a local-part character.
    let c = at + 1 < n ? text.charCodeAt(at + 1) : 0;
    if (c >= 128 || DOMAIN[c] !== 1 || at === floor) continue;
    c = text.charCodeAt(at - 1);
    if (c >= 128 || LOCAL[c] !== 1) continue;

    // Left: the run of local-part characters, then the first position that starts a word (a word boundary), as the old rule did.
    let left = at - 1;
    while (left > floor) {
      c = text.charCodeAt(left - 1);
      if (c >= 128 || LOCAL[c] !== 1) break;
      left--;
    }
    let start = -1;
    let prevWord = left > 0 && inClass(WORD, text.charCodeAt(left - 1));
    for (let k = left; k < at; k++) {
      const word = inClass(WORD, text.charCodeAt(k));
      if (word && !prevWord) {
        start = k;
        break;
      }
      prevWord = word;
    }
    if (start < 0) continue;

    // Right: the run of domain characters. The address ends at the last dot followed by two or more letters that end a word,
    // and every label before that dot must be present (no empty label).
    let stop = at + 1;
    while (stop < n && inClass(DOMAIN, text.charCodeAt(stop))) stop++;
    let end = -1;
    let labelStart = at + 1;
    for (let p = at + 1; p < stop; p++) {
      if (text.charCodeAt(p) !== DOT) continue;
      if (p === labelStart) break; // an empty label: nothing after it can extend the address
      let j = p + 1;
      while (j < stop && inClass(LETTER, text.charCodeAt(j))) j++;
      if (j - p - 1 >= 2 && !(j < n && inClass(WORD, text.charCodeAt(j)))) end = j;
      labelStart = p + 1;
    }
    if (end < 0) continue;

    spans.push(start, end);
    if (firstOnly) return spans;
    floor = end;
    from = end;
  }
}

const inClass = (t: Uint8Array, c: number): boolean => c < 128 && t[c] === 1;

/** Replace every email address in `text`. A decorator such as `@router.get` has no local part and is left alone. */
export function redactEmails(text: string): string {
  if (text.indexOf('@') < 0) return text;
  const spans = scan(text, false);
  if (spans.length === 0) return text;
  let out = '';
  let pos = 0;
  for (let i = 0; i < spans.length; i += 2) {
    out += text.slice(pos, spans[i]) + REDACTED_EMAIL;
    pos = spans[i + 1]!;
  }
  return out + text.slice(pos);
}

export function containsEmail(text: string): boolean {
  return text.indexOf('@') >= 0 && scan(text, true).length > 0;
}
