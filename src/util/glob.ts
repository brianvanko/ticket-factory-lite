// Copied from ticket-factory (MIT). See NOTICE.md.
/** Minimal glob matcher: `**` crosses directories, `*` stays inside one segment. */
export function globToRegExp(glob: string): RegExp {
  let re = '';
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === '*') {
      if (glob[i + 1] === '*') {
        i++;
        if (glob[i + 1] === '/') {
          i++;
          re += '(?:.*/)?';
        } else {
          re += '.*';
        }
      } else {
        re += '[^/]*';
      }
    } else if ('\\^$+?.()|{}[]'.includes(c)) {
      re += `\\${c}`;
    } else {
      re += c;
    }
  }
  // The `s` flag lets `.` match a newline, so `**` crosses a path that contains one. Without it `**` stopped at the newline while
  // `*` did not, and a protected glob such as `.github/**` missed `.github/x\n.ts`.
  return new RegExp(`^${re}$`, 's');
}

export function matchesAny(path: string, globs: string[]): boolean {
  return globs.some((g) => globToRegExp(g).test(path));
}
