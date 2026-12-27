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

// The last match, not the first: the agent's own summary comes earlier in the body and could imitate either one.
const lastGroup = (body: string, re: RegExp): string | undefined => [...body.matchAll(re)].at(-1)?.[1];
const originalTask = (body: string): string => lastGroup(body, /<summary>Original task<\/summary>\n\n([\s\S]*?)\n\n<\/details>/g)?.trim() ?? '';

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
  const prBody = (pr.body ?? '').replace(/\r\n/g, '\n');
  const id = lastGroup(prBody, /<!-- ticket-factory-lite task=([A-Za-z0-9][A-Za-z0-9_-]{0,60}) /g);
  if (!ref.startsWith(FEATURE_PREFIX) || ref.startsWith(`${FEATURE_PREFIX}evidence/`) || !id) throw new ConfigError('this is not a pull request the factory made');
  // Anyone can open a pull request between two existing branches of a public repository, and would then own its text.
  if (pr.user.type !== 'Bot' && !(await hasWriteAccess(gh, slug, pr.user))) throw new ConfigError('the pull request was opened by someone without write access');

  const commits = await gh.readAll<{ commit: { message: string; committer: { email: string } } }>(slug, `pulls/${number}/commits`);
  // The factory reworks only its own work: it must never undo or rewrite what a person added.
  if (commits.length === 0 || commits.length >= 250 || commits.some((c) => c.commit.committer.email !== BOT.email)) throw new ConfigError('the branch holds commits the factory did not make, so it will not be reworked');
  const done = new Set(commits.flatMap((c) => [...c.commit.message.matchAll(new RegExp(`^${REWORK_TRAILER}: (\\d+)$`, 'gm'))].map((m) => Number(m[1]))));
  if (done.has(commentId)) return { duplicate: `comment ${commentId} has already been acted on` };
  if (done.size >= repo.rework.maxPerPr) throw new ConfigError(`this pull request has been reworked ${done.size} times, the limit for ${repo.key}`);

  const original = originalTask(prBody) || pr.title;
  const description = [original, '', '## Rework requested on the pull request', 'The working tree already holds the change of the open pull request. Change it as follows, and keep what the request does not touch.', '', request].join('\n');
  return {
    task: { id, source: 'github-pr', title: pr.title.replace(`${id}: `, '').slice(0, 200), description, acceptanceCriteria: extractCriteria(original), comments: [], fields: {}, url: pr.html_url },
    baseBranch: pr.base.ref,
    resume: { branch: ref, headSha: pr.head.sha, number, url: pr.html_url, commentId },
  };
}

interface Issue {
  number: number;
  state: string;
  title: string;
  body: string | null;
  html_url: string;
  pull_request?: unknown;
  labels: ({ name: string } | string)[];
}

/**
 * A labelled issue as a task. The label is the approval: it must have been put there by someone with write access, and the
 * text must not have changed since by someone who has none. Comments are not read.
 */
export async function issueTask(gh: GitHubReads & { issueEditedAt(slug: string, number: number): Promise<string | null> }, repo: RepoEntry, number: number): Promise<Task> {
  const slug = repo.repository;
  if (!repo.issues.enabled) throw new ConfigError(`GitHub Issues intake is not switched on for ${repo.key}`);
  const label = repo.issues.label.toLowerCase();
  const issue = await gh.read<Issue>(slug, `issues/${number}`);
  if (!issue || issue.pull_request || issue.state !== 'open') throw new ConfigError(`${slug}#${number} is not an open issue`);
  if (!issue.labels.some((l) => (typeof l === 'string' ? l : l.name).toLowerCase() === label)) throw new ConfigError(`${slug}#${number} does not carry the label ${repo.issues.label}`);
  const events = await gh.readAll<{ event: string; created_at: string; actor: User | null; label?: { name: string } }>(slug, `issues/${number}/events`);
  const labelled = events.filter((e) => e.event === 'labeled' && e.label?.name.toLowerCase() === label).pop();
  // A bot with a label is an automation this factory knows nothing about: only a person's access can be checked.
  if (!labelled || !(await hasWriteAccess(gh, slug, labelled.actor))) throw new ConfigError(`the label on ${slug}#${number} was not put there by a user with write access`);
  const at = Date.parse(labelled.created_at);
  const edited = await gh.issueEditedAt(slug, number);
  const renamed = events.some((e) => e.event === 'renamed' && Date.parse(e.created_at) > at);
  if (renamed || (edited !== null && Date.parse(edited) >= at)) throw new ConfigError(`${slug}#${number} was edited after it was labelled. Read it again, then remove the label and add it back.`);
  // HTML comments do not show on the issue page, so whoever added the label did not read them.
  const body = (issue.body ?? '').replace(/\r\n/g, '\n').replace(/<!--[\s\S]*?(-->|$)/g, '').slice(0, MAX_TASK).trim();
  const title = issue.title.trim().slice(0, 120);
  return { id: `GH-${number}`, source: 'github-issue', title, description: body || title, acceptanceCriteria: extractCriteria(body), comments: [], fields: {}, url: issue.html_url };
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
