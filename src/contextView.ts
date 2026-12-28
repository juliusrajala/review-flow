import { basename } from 'node:path';
import type { ExtensionContext, WebviewView } from 'vscode';
import type { Git, Repository } from './git.ts';
import type { Store } from './store.ts';
import type { ReviewContext } from './context.ts';
import type { Snapshot, Snapshots } from './snapshots.ts';
import { chooseRepository, labelFor, type Targets } from './targets.ts';
import { refreshPull } from './github.ts';
import { page, section } from './contextHtml.ts';

type Code = typeof import('vscode');
type Action = (repo: Repository, store: Store) => Promise<void>;

type Baselines = Map<string, { published: string; files: Map<string, string | null> }>;

function changed(snapshot: Snapshot, value: ReviewContext | undefined, baselines: Baselines) {
  const agent = value?.agent;
  if (!agent) return false;
  if (snapshot.error || agent.base !== snapshot.head) return true;
  const files = snapshot.fingerprints;
  if (snapshot.target || !files) return false;
  const prior = baselines.get(snapshot.rootPath);
  if (prior?.published !== agent.published) {
    baselines.set(snapshot.rootPath, { published: agent.published, files: new Map(files) });
    return false;
  }
  return files.size !== prior.files.size || [...files].some(([path, hash]) => prior.files.get(path) !== hash);
}

function observe(snapshot: Snapshot, git: Git, render: () => void, baselines: Baselines) {
  let value: ReviewContext | undefined;
  let failed = false;
  let commit = '';
  let closed = false;
  const repo = git.repositories.find(item => item.rootUri.fsPath === snapshot.rootPath);
  if (snapshot.target?.kind === 'commits' && repo) {
    repo.getCommit(snapshot.target.tip).then(result => {
      if (closed) return;
      commit = result.message;
      render();
    }).catch(() => { /* Keep saved notes available if Git no longer has the commit. */ });
  }
  const watcher = snapshot.store!.onContextChange(next => {
    value = next;
    failed = false;
    render();
  }, () => { failed = true; render(); });

  function html() {
    const { rootPath, target, head } = snapshot;
    const branch = !target && repo?.state.HEAD?.name;
    const label = [basename(rootPath), labelFor(target), branch].filter(Boolean).join(' · ');
    if (failed) return '<p>Cannot read review context.</p>';
    const stale = changed(snapshot, value, baselines);
    return section(label, value, target?.tip ?? head, stale, commit);
  }
  return { snapshot, html, close() { closed = true; watcher.close(); } };
}

export function attachContext(view: WebviewView, snapshots: Snapshots, git: Git, baselines: Baselines = new Map()) {
  const states = new Map<string, ReturnType<typeof observe>>();
  let unsubscribe: (() => void) | undefined;
  const web = view.webview;
  web.options = { enableScripts: false, localResourceRoots: [] };
  function render() {
    const html = page([...states.values()].map(state => state.html()));
    if (web.html !== html) web.html = html;
  }
  function sync(entries: Map<string, Snapshot>) {
    for (const [path, state] of states) {
      if (state.snapshot === entries.get(path)) continue;
      state.close();
      states.delete(path);
    }
    for (const [path, snapshot] of entries) {
      if (snapshot.store && !states.has(path)) states.set(path, observe(snapshot, git, render, baselines));
    }
    render();
  }
  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    for (const state of states.values()) state.close();
    states.clear();
  }
  function visibility() {
    if (view.visible) unsubscribe ??= snapshots.subscribe(sync);
    else stop();
  }
  const listener = view.onDidChangeVisibility(visibility);
  view.onDidDispose(() => { listener.dispose(); stop(); });
  visibility();
}

export function registerContextView(context: ExtensionContext, vscode: Code, git: Git, targets: Targets, snapshots: Snapshots) {
  const baselines: Baselines = new Map();
  function command(name: string, action: Action) {
    return vscode.commands.registerCommand('reviewFlow.' + name, async () => {
      try {
        const repo = await chooseRepository(vscode, git, undefined, item => {
          const store = targets.current(item.rootUri.fsPath);
          return !!store && (store.target?.kind === 'github') === (name === 'refreshContext');
        });
        if (repo) await action(repo, await targets.get(repo.rootUri.fsPath));
      } catch (error) {
        vscode.window.showErrorMessage('Review Flow: ' + (error instanceof Error ? error.message : String(error)));
      }
    });
  }
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider('local.reviewContext', {
      resolveWebviewView(view) { attachContext(view, snapshots, git, baselines); }
    }),
    command('editContext', async (_, store) => {
      await vscode.window.showTextDocument(vscode.Uri.file(await store.editNotes()), { preview: false });
    }),
    command('refreshContext', async (_, store) => {
      const { github } = await store.loadContext();
      if (github) await store.savePullRequest(await refreshPull(github));
    })
  );
}
