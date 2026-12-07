// Copied from ticket-factory (MIT). See NOTICE.md.
/**
 * The environment the verification plane runs Docker with.
 *
 * The orchestrator's own environment holds real credentials (the model key, the
 * Jira and GitHub tokens). The plane builds and runs agent-written code, so it
 * gets an allowlist of ordinary host variables plus the synthetic values the
 * stack needs, never the orchestrator's environment as a whole. If anything
 * that looks like a real credential still ends up in it, the run is refused.
 */

const PASS_THROUGH = new Set([
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'TMPDIR',
  'TERM',
  'TZ',
  'LANG',
  // Where the Docker CLI finds its daemon, and nothing that carries registry credentials.
  'DOCKER_HOST',
  'DOCKER_CONTEXT',
  'DOCKER_CONFIG',
  'DOCKER_BUILDKIT',
  'DOCKER_DEFAULT_PLATFORM',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
]);
const PASS_PREFIXES = ['LC_', 'COMPOSE_', 'XDG_'];

/** Names that mean a secret. Matched against every variable that would reach the plane. */
const SECRET_NAME = /(TOKEN|SECRET|PASSWORD|PASSWD|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|DSN|DATABASE_URL|AUTH)/i;
/** Shapes of real keys and tokens, whatever the variable is called. */
const SECRET_VALUE =
  /xox[abpors]-[A-Za-z0-9-]{10,}|gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,}|sk-ant-[A-Za-z0-9_-]{20,}|sk-[A-Za-z0-9]{32,}|AKIA[0-9A-Z]{16}|ATATT3[A-Za-z0-9_=-]{20,}|-----BEGIN [A-Z ]*PRIVATE KEY-----|postgres(?:ql)?:\/\/[^:@/\s]+:[^@\s]{4,}@(?!localhost|127\.0\.0\.1|postgres[:/])/;

export class RealCredentialError extends Error {
  constructor(readonly names: string[]) {
    super(`refusing to run the verification plane: these variables look like real credentials: ${names.join(', ')}. The stack gets synthetic values only.`);
    this.name = 'RealCredentialError';
  }
}

/**
 * Builds the plane's environment from the allowlisted host variables and `extra`
 * (the synthetic values the stack is configured with). Throws `RealCredentialError`
 * if any variable in `extra` has a secret-looking name or value.
 */
export function planeEnv(extra: Record<string, string> = {}, host: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(host)) {
    if (value === undefined) continue;
    if (PASS_THROUGH.has(key) || PASS_PREFIXES.some((p) => key.startsWith(p))) env[key] = value;
  }
  const merged = { ...env, ...extra };
  // The final environment is screened, not only `extra`: an allowed name can still carry a credential-shaped value.
  const suspicious = Object.entries(merged)
    .filter(([key, value]) => (key in extra && SECRET_NAME.test(key)) || SECRET_VALUE.test(value))
    .map(([key]) => key);
  if (suspicious.length > 0) throw new RealCredentialError(suspicious);
  return merged;
}
