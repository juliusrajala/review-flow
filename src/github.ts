import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { PullRequest } from './context.ts';

const run = promisify(execFile);

export function githubRepo(remote = '') {
  const match = /^(?:https:\/\/github\.com\/|(?:ssh:\/\/)?git@github\.com[:/])([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote);
  return match?.[1];
}

interface ApiPull {
  number: number;
  title: string;
  body: string | null;
  user: { login: string };
  head: { sha: string; ref: string };
  base: { sha: string; ref: string };
}

export interface OpenPull extends PullRequest {
  baseCommit: string;
  baseBranch: string;
  branch: string;
}

async function request<T>(endpoint: string) {
  const { stdout } = await run('gh', ['api', '--hostname', 'github.com', endpoint], {
    timeout: 30000, maxBuffer: 16 * 1024 * 1024, env: { ...process.env, GH_PROMPT_DISABLED: '1' }
  });
  return JSON.parse(stdout) as T;
}

export async function refreshPull(pr: PullRequest, load = request<ApiPull>) {
  const match = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)$/.exec(pr.url);
  if (!match) throw Error('Invalid saved PR. Select the PR again.');
  const current = await load(`repos/${match[1]}/pulls/${match[2]}`).catch(() => {
    throw Error('Cannot refresh the PR description. Check your GitHub CLI access.');
  });
  return { ...pr, title: current.title, description: current.body ?? '', author: current.user.login, head: current.head.sha };
}

export async function pullRequests(repo: string, fetchPulls = request<ApiPull[]>): Promise<OpenPull[]> {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error('Invalid GitHub repository.');
  const pulls = await fetchPulls(`repos/${repo}/pulls?state=open&sort=updated&per_page=100`);
  return pulls.map(pr => ({
    title: pr.title, description: pr.body ?? '', author: pr.user.login, number: pr.number,
    url: `https://github.com/${repo}/pull/${pr.number}`, head: pr.head.sha, branch: pr.head.ref,
    baseCommit: pr.base.sha, baseBranch: pr.base.ref
  }));
}

// Pin the advertised objects outside the branch namespace. Do not update FETCH_HEAD,
// remote-tracking branches, tags, the index, or the user's working files.
export async function fetchPull(root: string, remote: string, pr: OpenPull) {
  const refs = [...new Set([pr.baseCommit, pr.head])].map(sha => {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw Error('Invalid GitHub commit ID.');
    return `${sha}:refs/review-flow/${sha}`;
  });
  await run('git', ['fetch', '--no-write-fetch-head', '--no-tags', '--no-recurse-submodules', '--refmap=',
    '--', remote, ...refs], { cwd: root, timeout: 90000, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });
}
