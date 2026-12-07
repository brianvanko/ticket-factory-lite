// Copied from ticket-factory (MIT). See NOTICE.md.
/**
 * Removes strings that look like credentials from text that is about to be stored. This is a safety net, not a
 * promise: stored trajectories are still local, git-ignored files. Patterns are deliberately broad.
 */
const PATTERNS: [RegExp, string][] = [
  [/sk-[A-Za-z0-9_-]{16,}/g, '[redacted:api-key]'],
  [/gh[pousr]_[A-Za-z0-9]{20,}/g, '[redacted:github-token]'],
  [/github_pat_[A-Za-z0-9_]{20,}/g, '[redacted:github-token]'],
  // AKIA is a long-term access key id, ASIA a temporary one (from SSO or an assumed role).
  [/(?:AKIA|ASIA)[0-9A-Z]{16}/g, '[redacted:aws-key]'],
  [/xox[abprs]-[A-Za-z0-9-]{10,}/g, '[redacted:slack-token]'],
  [/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, '[redacted:jwt]'],
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]+):([^\s@/]+)@/gi, '$1$2:[redacted:password]@'],
  [/(authorization:\s*bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[redacted:token]'],
  [/(password|passwd|secret|api[_-]?key|token)(["']?\s*[:=]\s*["']?)([^\s"',;]{8,})/gi, '$1$2[redacted]'],
];

export function scrub(text: string): string {
  let out = text;
  for (const [re, to] of PATTERNS) out = out.replace(re, to);
  return out;
}
