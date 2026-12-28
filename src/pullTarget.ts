import type { Repository } from './git.ts';
import type { Target } from './store.ts';
import { fetchPull, githubRepo, pullRequests, type OpenPull } from './github.ts';

type Code = typeof import('vscode');

function remoteChoices(repo: Repository) {
  const choices = repo.state.remotes.flatMap(remote => {
    const label = githubRepo(remote.fetchUrl);
    return label ? [{ label, description: remote.name, remote: remote.name }] : [];
  });
  if (!choices.length) throw Error('No GitHub.com remote found.');
  return choices;
}

function pullChoices(pulls: OpenPull[], repo: Repository) {
  const head = repo.state.HEAD;
  return pulls.map(pr => ({
    label: `#${pr.number} ${pr.title}`,
    description: `@${pr.author} · ${pr.branch} → ${pr.baseBranch}`,
    rank: pr.head === head?.commit ? 0 : pr.branch === head?.name ? 1 : 2,
    pr
  })).sort((a, b) => a.rank - b.rank);
}

export interface PullSelection {
  target: Target;
  pr: OpenPull;
}

export async function pickPullTarget(vscode: Code, repo: Repository, lookup = pullRequests, fetchCommits = fetchPull): Promise<PullSelection | undefined> {
  const remote = await vscode.window.showQuickPick(remoteChoices(repo), { title: 'Review GitHub PR · Select repository' });
  if (!remote) return;
  const pulls = await lookup(remote.label).catch(() => {
    throw Error('GitHub lookup failed. Check your connection, GitHub CLI installation and gh auth status.');
  });
  if (!pulls.length) throw Error(`No open PRs in ${remote.label}. Check the selected remote.`);
  const selected = await vscode.window.showQuickPick(pullChoices(pulls, repo), {
    title: `Review GitHub PR · ${remote.label}`, matchOnDescription: true,
    placeHolder: 'Select a PR to fetch its commits and review changes without switching branches'
  });
  if (!selected) return;
  const { pr } = selected;
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Preparing PR #${pr.number}…` }, async () => {
    await fetchCommits(repo.rootUri.fsPath, remote.remote, pr).catch(() => {
      throw Error(`Cannot fetch PR #${pr.number} from ${remote.remote}. Check Git access and select the PR again.`);
    });
    const base = await repo.getMergeBase(pr.baseCommit, pr.head);
    if (!base) throw Error('No PR merge base found. Fetch the full history and try again.');
    const label = `#${pr.number} · ${pr.branch} → ${pr.baseBranch}`;
    return { target: { kind: 'github' as const, label, base, tip: pr.head }, pr };
  });
}
