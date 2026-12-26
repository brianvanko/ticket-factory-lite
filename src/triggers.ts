// Work that starts on GitHub. Whatever rang the bell only names a repository and a number. Everything else is read here,
// with the factory's own credential: the text, who asked, and whether they may.
import { ConfigError, type RepoEntry, type Task } from './config.js';
import { BOT, FEATURE_PREFIX } from './git.js';
import { extractCriteria } from './sources/manual.js';
import type { Reporter } from './sources/jira.js';
import { scrub } from './util/scrub.js';

export interface GitHubReads {
  read<T>(slug: string, path: string): Promise<T | null>;
  readAll<T>(slug: string, path: string): Promise<T[]>;
  comment(slug: string, number: number, body: string): Promise<void>;
}

const MAX_REQUEST = 8000;
const MAX_TASK = 20_000;
export const REWORK_COMMAND = '/factory rework';
export const REWORK_TRAILER = 'Factory-Rework-Comment';

interface User {
  login: string;
  type?: string;
}

/** Write access as GitHub reports it now. `maintain` comes back as write and `triage` as read. */
export async function hasWriteAccess(gh: GitHubReads, slug: string, user: User | null | undefined): Promise<boolean> {
  if (!user || !/^[A-Za-z0-9-]{1,39}$/.test(user.login)) return false;
  const got = await gh.read<{ permission: string }>(slug, `collaborators/${user.login}/permission`);
  return got?.permission === 'admin' || got?.permission === 'write';
}

export interface Resume {
  branch: string;
  headSha: string;
  number: number;
  url: string;
  commentId: number;
}

export interface ReworkRequest {
  task: Task;
  baseBranch: string;
  resume: Resume;
}

interface Pull {
  number: number;
  state: string;
  title: string;
  body: string | null;
  html_url: string;
  draft: boolean;
  user: User;
  head: { ref: string; sha: string; repo: { full_name: string } | null };
  base: { ref: string; repo: { full_name: string } };
}

const originalTask = (body: string): string => /<summary>Original task<\/summary>\n\n([\s\S]*?)\n\n<\/details>/.exec(body)?.[1]?.trim() ?? '';

/** Checks everything before anything is cloned or any agent is paid for. Throws ConfigError with the reason. */
export async function reworkRequest(gh: GitHubReads, repo: RepoEntry, number: number, commentId: number): Promise<ReworkRequest | { duplicate: string }> {
  const slug = repo.repository;
  if (!repo.rework.enabled) throw new ConfigError(`rework from comments is not switched on for ${repo.key}`);
  const comment = await gh.read<{ body: string; user: User; issue_url: string }>(slug, `issues/comments/${commentId}`);
  if (!comment || !comment.issue_url.toLowerCase().endsWith(`/repos/${slug}/issues/${number}`.toLowerCase())) throw new ConfigError(`comment ${commentId} is not on pull request ${number} of ${slug}`);
  const lines = (comment.body ?? '').trim().split('\n');
  const first = lines[0]!.trim();
  if (first !== REWORK_COMMAND && !first.startsWith(`${REWORK_COMMAND} `)) throw new ConfigError(`the comment does not start with ${REWORK_COMMAND}`);
  if (comment.user.type === 'Bot' || !(await hasWriteAccess(gh, slug, comment.user))) throw new ConfigError(`${comment.user.login} does not have write access to ${slug}, so cannot ask for rework`);
  const request = [first.slice(REWORK_COMMAND.length), ...lines.slice(1)].join('\n').trim().slice(0, MAX_REQUEST);
  if (!request) throw new ConfigError(`say what to change after ${REWORK_COMMAND}`);

  const pr = await gh.read<Pull>(slug, `pulls/${number}`);
  if (!pr || pr.state !== 'open') throw new ConfigError(`pull request ${number} of ${slug} is not open`);
  if (pr.head.repo?.full_name.toLowerCase() !== slug.toLowerCase()) throw new ConfigError('the pull request comes from a fork');
  const ref = pr.head.ref;
  const id = /<!-- ticket-factory-lite task=([A-Za-z0-9][A-Za-z0-9_-]{0,60}) /.exec(pr.body ?? '')?.[1];
  if (!ref.startsWith(FEATURE_PREFIX) || ref.startsWith(`${FEATURE_PREFIX}evidence/`) || !id) throw new ConfigError('this is not a pull request the factory made');
  // Anyone can open a pull request between two existing branches of a public repository, and would then own its text.
  if (pr.user.type !== 'Bot' && !(await hasWriteAccess(gh, slug, pr.user))) throw new ConfigError('the pull request was opened by someone without write access');

  const commits = await gh.readAll<{ commit: { message: string; committer: { email: string } } }>(slug, `pulls/${number}/commits`);
  // The factory reworks only its own work: it must never undo or rewrite what a person added.
  if (commits.length === 0 || commits.length >= 250 || commits.some((c) => c.commit.committer.email !== BOT.email)) throw new ConfigError('the branch holds commits the factory did not make, so it will not be reworked');
  const done = new Set(commits.flatMap((c) => [...c.commit.message.matchAll(new RegExp(`^${REWORK_TRAILER}: (\\d+)$`, 'gm'))].map((m) => Number(m[1]))));
  if (done.has(commentId)) return { duplicate: `comment ${commentId} has already been acted on` };
  if (done.size >= repo.rework.maxPerPr) throw new ConfigError(`this pull request has been reworked ${done.size} times, the limit for ${repo.key}`);

  const original = originalTask(pr.body ?? '') || pr.title;
  const description = [original, '', '## Rework requested on the pull request', 'The working tree already holds the change of the open pull request. Change it as follows, and keep what the request does not touch.', '', request].join('\n');
  return {
    task: { id, source: 'github-pr', title: pr.title.replace(`${id}: `, '').slice(0, 200), description, acceptanceCriteria: extractCriteria(original), comments: [], fields: {}, url: pr.html_url },
    baseBranch: pr.base.ref,
    resume: { branch: ref, headSha: pr.head.sha, number, url: pr.html_url, commentId },
  };
}

/** Comments on the issue or pull request that asked. A comment that cannot be posted never fails a run. */
export function githubReporter(gh: GitHubReads, slug: string, number: number, log: (m: string) => void): Reporter {
  const say = async (text: string): Promise<void> => {
    try {
      await gh.comment(slug, number, text);
    } catch (err) {
      log(`could not comment on ${slug}#${number}: ${scrub(String(err)).slice(0, 200)}`);
    }
  };
  return { started: say, finished: (_ok, text) => say(text) };
}
