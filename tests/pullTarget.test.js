const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { githubRepo, pullRequests, fetchPull, refreshPull } = require('../src/github.ts');
const { pickPullTarget } = require('../src/pullTarget.ts');
const { pickTarget } = require('../src/targets.ts');
const { storeFor } = require('../src/store.ts');

const remote = { name: 'origin', fetchUrl: 'git@github.com:o/r.git' };
const repo = { rootUri: { fsPath: '/work' }, state: { remotes: [remote], HEAD: { name: 'topic' } } };
const pr = { title: 'PR', head: '2'.repeat(40), baseCommit: '1'.repeat(40), baseBranch: 'main', branch: 'topic',
  author: 'user', number: 42, url: 'https://github.com/o/r/pull/42', description: 'Details' };
const vscode = { ProgressLocation: { Notification: 15 }, window: {
  showQuickPick: items => items[0], withProgress: (_, run) => run()
} };

test('PR picker reads open PRs even when local HEAD has its own PR', async () => {
  assert.equal(githubRepo(remote.fetchUrl), 'o/r');
  assert.equal(githubRepo('https://github.com/o/r'), 'o/r');
  assert.equal(githubRepo('https://github.com.evil/o/r'), undefined);
  const pulls = await pullRequests('o/r', async endpoint => {
    assert.equal(endpoint, 'repos/o/r/pulls?state=open&sort=updated&per_page=100');
    return [{ head: { sha: pr.head, ref: 'topic' }, base: { sha: pr.baseCommit, ref: 'main' }, title: 'PR', number: 42, body: 'Details', user: { login: 'user' } }];
  });
  assert.deepEqual(pulls, [pr]);
  await assert.rejects(fetchPull('/work', 'origin', { ...pr, head: '--help' }), /Invalid GitHub commit/);
});

test('refresh reads the selected PR without changing the comparison', async () => {
  const updated = await refreshPull(pr, async endpoint => {
    assert.equal(endpoint, 'repos/o/r/pulls/42');
    return { title: 'Updated', body: 'New text', user: { login: 'user' }, head: { sha: pr.head } };
  });
  assert.deepEqual(updated, { ...pr, title: 'Updated', description: 'New text' });
  await assert.rejects(refreshPull(pr, async () => { throw Error('offline'); }), /Cannot refresh/);
});

test('target picker routes to GitHub and handles cancellation and missing remotes', async () => {
  const pick = { window: { showQuickPick: items => items.find(item => item.label === 'Review GitHub PR') } };
  assert.equal(await pickTarget(pick, repo), undefined);
  await assert.rejects(pickTarget(pick, { ...repo, state: { remotes: [] } }), /No GitHub/);
  const cancel = { window: { showQuickPick: items => items[0].pr ? undefined : items[0] } };
  assert.equal(await pickPullTarget(cancel, repo, async () => [pr]), undefined);
});

test('failed PR preparation cannot select a partial comparison', async () => {
  const fail = async () => { throw Error('offline'); };
  await assert.rejects(pickPullTarget(vscode, repo, fail), /lookup failed/);
  await assert.rejects(pickPullTarget(vscode, repo, async () => []), /No open PRs/);
  await assert.rejects(pickPullTarget(vscode, repo, async () => [pr], fail), /Cannot fetch/);
  const shallow = { ...repo, getMergeBase: async () => undefined };
  await assert.rejects(pickPullTarget(vscode, shallow, async () => [pr], async () => {}), /merge base/);
});

function git(cwd, ...args) {
  return execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false', ...args],
    { cwd, encoding: 'utf8' }).trim();
}

test('fetches missing PR commits, pins the merge base and keeps staged and unstaged work', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-pr-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const origin = join(dir, 'origin');
  const work = join(dir, 'work');
  await mkdir(origin);
  git(origin, 'init', '-q', '-b', 'main');
  async function commit(name) {
    await writeFile(join(origin, name), name);
    git(origin, 'add', name);
    git(origin, 'commit', '-qm', name);
    return git(origin, 'rev-parse', 'HEAD');
  }
  const base = await commit('shared');
  git(dir, 'clone', '-q', origin, work);
  const baseCommit = await commit('main-only');
  git(origin, 'switch', '-qc', 'topic', base);
  const head = await commit('pr-only');
  await writeFile(join(work, 'shared'), 'staged');
  git(work, 'add', 'shared');
  await writeFile(join(work, 'shared'), 'unstaged');
  const before = git(work, 'status', '-sb');
  const checkout = await storeFor(work, join(dir, 'data'));
  const local = { ...repo, rootUri: { fsPath: work }, getMergeBase: async (a, b) => git(work, 'merge-base', a, b) };
  const pull = { ...pr, baseCommit, head };
  const result = await pickPullTarget(vscode, local, async () => [{ ...pr, branch: 'other' }, pull]);
  assert.equal(result.target.base, base);
  assert.equal(result.target.tip, head);
  await assert.rejects(checkout.select(result.target, pr), /does not match/);
  assert.equal((await checkout.active()).target, null);
  await checkout.select(result.target, result.pr);
  const active = await checkout.active();
  assert.equal(git(work, 'diff', '--name-only', active.target.base, active.target.tip), 'pr-only');
  assert.deepEqual((await active.loadContext()).github, pull);
  assert.equal((await checkout.loadContext()).github, null);
  assert.equal(git(work, 'status', '-sb'), before);
  assert.equal(git(work, 'rev-parse', 'origin/main'), base);
});
