const { basename } = require('node:path');
const { storeFor } = require('./store');

function labelFor(target) {
  return target ? target.label + ' · ' + target.tip.slice(0, 8) : 'Working Tree';
}

function targetFragment(target) {
  return target ? 'review-' + target.base + '-' + target.tip : '';
}

// The same tip may appear in multiple reviews. Give each pair its own
// editor URI so an old tab cannot post a draft to a different comparison.
function tipUri(git, file, target) {
  return git.toGitUri(file, target.tip).with({ fragment: targetFragment(target) });
}

async function revision(vscode, repo, refs, title) {
  const head = repo.state.HEAD;
  const items = [{ label: 'Enter commit ID…' }];
  if (head?.commit) items.unshift({ label: 'HEAD', description: head.name, hash: head.commit });
  for (const ref of refs) {
    if (!ref.name || !ref.commit || ref.type > 1) continue;
    items.push({ label: ref.name, description: (ref.type === 1 ? 'remote · ' : '') + ref.commit.slice(0, 8), hash: ref.commit });
  }
  const picked = await vscode.window.showQuickPick(items, { title, matchOnDescription: true });
  if (!picked || picked.hash) return picked;
  const hash = await vscode.window.showInputBox({
    title, prompt: 'Enter a local commit ID',
    validateInput: value => /^[0-9a-f]{7,64}$/i.test(value) ? undefined : 'Enter 7–64 hexadecimal digits.'
  });
  if (!hash) return;
  const commit = await repo.getCommit(hash);
  return { label: commit.hash.slice(0, 8), hash: commit.hash };
}

async function pickTarget(vscode, repo, current) {
  const option = await vscode.window.showQuickPick([
    { label: 'Working Tree', description: 'HEAD and local changes' },
    { label: 'Compare Branches', mode: 'branch', description: 'Changes since the common ancestor' },
    { label: 'Compare Commits', mode: 'commits', description: 'Direct comparison of two revisions' }
  ], { title: basename(repo.rootUri.fsPath) + ' · ' + labelFor(current) });
  if (!option) return;
  if (!option.mode) return null;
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

// The checkout owns the selection. Other windows and running agents see the same pair.
function registerTargets(context, vscode, git) {
  const states = new Map();
  const changed = new vscode.EventEmitter();
  const report = error => vscode.window.showErrorMessage('Review Flow: ' + (error.message ?? error));

  function open(repo) {
    const root = repo.rootUri.fsPath;
    if (repo.rootUri.scheme !== 'file' || states.has(root)) return;
    const state = { version: 0 };
    states.set(root, state);
    async function refresh() {
      const version = ++state.version;
      const store = await state.checkout.active();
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
      if (states.get(root) !== state) return watcher.close();
      state.watcher = watcher;
      state.refresh = refresh;
      await refresh();
    })();
    state.ready.finally(() => { state.initialized = true; }).catch(report);
  }

  function close(repo) {
    const root = repo.rootUri.fsPath;
    states.get(root)?.watcher?.close();
    states.delete(root);
  }

  async function get(root) {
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

  async function choose(root) {
    const repos = git.repositories.filter(repo => repo.rootUri.scheme === 'file');
    let repo = repos.find(repo => repo.rootUri.fsPath === root);
    if (!repos.length) throw Error('Open a Git checkout first.');
    if (!repo && repos.length === 1) repo = repos[0];
    if (!repo) {
      const items = repos.map(repo => ({ label: basename(repo.rootUri.fsPath), description: repo.rootUri.fsPath, repo }));
      repo = (await vscode.window.showQuickPick(items, { title: 'Select a repository' }))?.repo;
    }
    if (!repo) return;
    const path = repo.rootUri.fsPath;
    const state = states.get(path);
    if (!state) return;
    // Allow a new selection even if a previously saved target cannot load.
    await state.ready.catch(() => {});
    if (!state.refresh) throw Error('Review storage unavailable.');
    const target = await pickTarget(vscode, repo, state.store?.target);
    if (target === undefined || states.get(path) !== state) return;
    await state.checkout.select(target);
    state.ready = state.refresh();
    await state.ready;
  }

  context.subscriptions.push(changed, git.onDidOpenRepository(open), git.onDidCloseRepository(close),
    vscode.commands.registerCommand('reviewFlow.selectTarget', root => choose(root).catch(report)),
    { dispose() {
      for (const state of states.values()) state.watcher?.close();
      states.clear();
    } });
  git.repositories.forEach(open);
  return { get, onChange: changed.event, current: root => states.get(root)?.store };
}

module.exports = { targetFragment, tipUri, labelFor, pickTarget, registerTargets };
