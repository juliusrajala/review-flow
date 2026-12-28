import type { FSWatcher } from 'node:fs';
import { basename } from 'node:path';
import type { ExtensionContext, QuickPickItem, Uri } from 'vscode';
import type { Git, Ref, Repository } from './git.ts';
import type { Checkout, Store, Target } from './store.ts';
import { storeFor } from './store.ts';
import { pickPullTarget, type PullSelection } from './pullTarget.ts';
import { errorMessage } from './errors.ts';

interface State {
  version: number;
  ready: Promise<void>;
  initialized?: boolean;
  checkout?: Checkout;
  store?: Store;
  watcher?: FSWatcher;
  refresh?: () => Promise<void>;
}

export type Targets = ReturnType<typeof registerTargets>;

function labelFor(target?: Target | null) {
  return target ? target.label + ' · ' + target.tip.slice(0, 8) : 'Working Tree';
}

function targetFragment(target?: Target | null) {
  return target ? 'review-' + target.base + '-' + target.tip : '';
}

// The same tip may appear in multiple reviews. Give each pair its own
// editor URI so an old tab cannot post a draft to a different comparison.
function tipUri(git: Git, file: Uri, target: Target) {
  return git.toGitUri(file, target.tip).with({ fragment: targetFragment(target) });
}

async function revision(vscode: typeof import('vscode'), repo: Repository, refs: Ref[], title: string) {
  const head = repo.state.HEAD;
  const items: (QuickPickItem & { hash?: string })[] = [{ label: 'Enter commit ID…' }];
  if (head?.commit) items.unshift({ label: 'HEAD', description: head.name, hash: head.commit });
  for (const ref of refs) {
    if (!ref.name || !ref.commit || ref.type > 1) continue;
    items.push({ label: ref.name, description: (ref.type === 1 ? 'remote · ' : '') + ref.commit.slice(0, 8), hash: ref.commit });
  }
  const picked = await vscode.window.showQuickPick(items, { title, matchOnDescription: true });
  if (!picked) return;
  if (picked.hash) return { label: picked.label, hash: picked.hash };
  const hash = await vscode.window.showInputBox({
    title, prompt: 'Enter a local commit ID',
    validateInput: value => /^[0-9a-f]{7,64}$/i.test(value) ? undefined : 'Enter 7–64 hexadecimal digits.'
  });
  if (!hash) return;
  const commit = await repo.getCommit(hash);
  return { label: commit.hash.slice(0, 8), hash: commit.hash };
}

async function pickTarget(vscode: typeof import('vscode'), repo: Repository, current?: Target | null): Promise<Target | PullSelection | null | undefined> {
  const option = await vscode.window.showQuickPick<QuickPickItem & { mode?: Target['kind'] | 'github' }>([
    { label: 'Working Tree', description: 'HEAD and local changes' },
    { label: 'Review GitHub PR', mode: 'github', description: 'Fetch changes and the PR description' },
    { label: 'Compare Branches', mode: 'branch', description: 'Changes since the common ancestor' },
    { label: 'Compare Commits', mode: 'commits', description: 'Direct comparison of two revisions' }
  ], { title: basename(repo.rootUri.fsPath) + ' · ' + labelFor(current) });
  if (!option) return;
  if (!option.mode) return null;
  if (option.mode === 'github') return pickPullTarget(vscode, repo);
  const refs = await repo.getRefs({ pattern: ['refs/heads', 'refs/remotes'], sort: 'committerdate', count: 1000 });
  const from = await revision(vscode, repo, refs, '1/2 · Select the base');
  if (!from) return;
  const to = await revision(vscode, repo, refs, '2/2 · Select the revision to review');
  if (!to) return;
  const branch = option.mode === 'branch';
  const base = branch ? await repo.getMergeBase(from.hash, to.hash) : from.hash;
  if (!base) throw Error('No common ancestor found. Check the local history or compare commits directly.');
  return { kind: option.mode, base, tip: to.hash, label: from.label + (branch ? ' … ' : ' → ') + to.label };
}

// Open a repository and start watching its checkout for target changes.
function openRepository(repo: Repository, states: Map<string, State>, changed: { fire: (repo: Repository) => void }, report: (error: unknown) => void) {
  const root = repo.rootUri.fsPath;
  if (repo.rootUri.scheme !== 'file' || states.has(root)) return;
  const state: State = { version: 0, ready: Promise.resolve() };
  states.set(root, state);
  async function refresh() {
    const version = ++state.version;
    const store = await state.checkout!.active();
    if (states.get(root) !== state || version !== state.version) return;
    if (state.store && JSON.stringify(store.target) === JSON.stringify(state.store.target)) return;
    state.store = store;
    if (state.initialized) changed.fire(repo);
  }
  state.ready = (async () => {
    state.checkout = await storeFor(root);
    if (states.get(root) !== state) return;
    const watcher = await state.checkout.watchTarget(() => {
      state.ready = refresh();
      state.ready.catch(report);
    }, report);
    if (states.get(root) !== state) { watcher.close(); return; }
    state.watcher = watcher;
    state.refresh = refresh;
    await refresh();
  })();
  state.ready.finally(() => { state.initialized = true; }).catch(report);
}

export async function chooseRepository(vscode: typeof import('vscode'), git: Git, root?: string, include = (_repo: Repository) => true) {
  const repos = git.repositories.filter(repo => repo.rootUri.scheme === 'file' && include(repo));
  let repo = repos.find(repo => repo.rootUri.fsPath === root);
  if (!repos.length) throw Error('Open a Git checkout first.');
  if (!repo && repos.length === 1) repo = repos[0];
  if (!repo) {
    const items = repos.map(repo => ({ label: basename(repo.rootUri.fsPath), description: repo.rootUri.fsPath, repo }));
    repo = (await vscode.window.showQuickPick(items, { title: 'Select a repository' }))?.repo;
  }
  return repo;
}

type SelectionMode = 'pick' | 'github' | 'working';

function selectMode(mode: SelectionMode, vscode: typeof import('vscode'), repo: Repository, current?: Target | null) {
  if (mode === 'working') return null;
  if (mode === 'github') return pickPullTarget(vscode, repo);
  return pickTarget(vscode, repo, current);
}

async function chooseTarget(root: string | undefined, git: Git, vscode: typeof import('vscode'), states: Map<string, State>, mode: SelectionMode) {
  const repo = await chooseRepository(vscode, git, root, item => mode !== 'working' || !!states.get(item.rootUri.fsPath)?.store?.target);
  if (!repo) return;
  const path = repo.rootUri.fsPath;
  const state = states.get(path);
  if (!state) return;
  // Allow a new selection even if a previously saved target cannot load.
  await state.ready.catch(() => {});
  if (!state.refresh) throw Error('Review storage unavailable.');
  const previous = state.store;
  const selection = await selectMode(mode, vscode, repo, previous?.target);
  if (selection === undefined || states.get(path) !== state) return;
  if (previous !== state.store) throw Error('Review target changed. Select again.');
  if (selection && 'pr' in selection) await state.checkout!.select(selection.target, selection.pr);
  else await state.checkout!.select(selection);
  state.ready = state.refresh();
  await state.ready;
}

// The checkout owns the selection. Other windows and running agents see the same pair.
function registerTargets(context: ExtensionContext, vscode: typeof import('vscode'), git: Git) {
  const states = new Map<string, State>();
  const changed = new vscode.EventEmitter<Repository>();
  const report = (error: unknown) => vscode.window.showErrorMessage('Review Flow: ' + errorMessage(error));

  function updateActions() {
    const stores = [...states.values()].flatMap(state => state.store ? [state.store] : []);
    const flags = {
      hasLocal: stores.some(store => store.target?.kind !== 'github'),
      hasPull: stores.some(store => store.target?.kind === 'github'),
      hasComparison: stores.some(store => !!store.target)
    };
    for (const [key, value] of Object.entries(flags)) {
      void vscode.commands.executeCommand('setContext', 'reviewFlow.' + key, value);
    }
  }

  function open(repo: Repository) {
    openRepository(repo, states, changed, report);
    states.get(repo.rootUri.fsPath)?.ready.then(updateActions, updateActions);
  }

  function close(repo: Repository) {
    const root = repo.rootUri.fsPath;
    states.get(root)?.watcher?.close();
    states.delete(root);
    updateActions();
  }

  async function get(root: string) {
    const state = states.get(root);
    if (!state) throw Error('Open the Git checkout first.');
    let pending;
    do {
      pending = state.ready;
      await pending;
    } while (pending !== state.ready);
    if (!state.store) throw Error('Review target unavailable.');
    return state.store;
  }

  function choose(mode: SelectionMode, root?: string) {
    return chooseTarget(root, git, vscode, states, mode).catch(report);
  }

  context.subscriptions.push(changed, git.onDidOpenRepository(open), git.onDidCloseRepository(close),
    changed.event(updateActions),
    vscode.commands.registerCommand('reviewFlow.selectTarget', root => choose('pick', root)),
    vscode.commands.registerCommand('reviewFlow.reviewPull', () => choose('github')),
    vscode.commands.registerCommand('reviewFlow.backToWorkingTree', () => choose('working')),
    { dispose() {
      for (const state of states.values()) state.watcher?.close();
      states.clear();
    } });
  git.repositories.forEach(open);
  return { get, onChange: changed.event, current: (root: string) => states.get(root)?.store };
}

export { targetFragment, tipUri, labelFor, pickTarget, registerTargets };
