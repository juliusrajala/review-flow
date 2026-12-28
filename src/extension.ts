import { randomBytes } from 'node:crypto';
import type { ExtensionContext, TextEditor, WebviewView } from 'vscode';
import type { Git } from './git.ts';
import type { FileNode, Folder } from './review.ts';
import type { TreeAction, TreeRow } from './contracts.ts';
import type { Icons } from './icons.ts';
import type { Snapshot, Snapshots } from './snapshots.ts';
import { registerComments, type Comments } from './comments.ts';
import { loadIcons } from './icons.ts';
import { closeReviewsOnTargetChange, openReview } from './multiDiff.ts';
import { registerTargets, labelFor, targetFragment } from './targets.ts';
import { createSnapshots } from './snapshots.ts';
import { registerContextView } from './contextView.ts';
import { registerFlowView } from './flowView.ts';

export interface Entry extends Pick<Snapshot, 'files' | 'target' | 'error'> {
  tree?: TreeRow;
  rootName?: string;
}

export type { TreeAction, TreeRow } from './contracts.ts';

function serialize(node: FileNode | Folder, id: string, icons?: Icons, root = true): TreeRow {
  const { name, added, removed, skipped, badge } = node;
  const row: TreeRow = { id, name, added, removed, skipped, badge };
  if (icons) row.icons = icons(name, !!node.children, root);
  if (node.children) {
    row.children = Array.from(node.children, ([key, child]) =>
      serialize(child, id.replace(/\/$/, '') + '/' + key, icons, false));
  }
  return row;
}

function refreshCommand(vscode: typeof import('vscode'), snapshots: Snapshots) {
  return vscode.commands.registerCommand('reviewFlow.refreshChanges', async () => {
    try {
      await snapshots.refresh();
    } catch (error) {
      vscode.window.showErrorMessage('Review Flow: ' + (error instanceof Error ? error.message : String(error)));
    }
  });
}

function activate(context: ExtensionContext) {
  const vscode: typeof import('vscode') = require('vscode');
  const git = vscode.extensions.getExtension<{ getAPI(version: 1): Git }>('vscode.git')!.exports.getAPI(1);
  const targets = registerTargets(context, vscode, git);
  const snapshots = createSnapshots(git, undefined, targets);
  const comments = registerComments(context, vscode, git, targets);
  let collapseChanges: (() => void) | undefined;
  context.subscriptions.push(snapshots, closeReviewsOnTargetChange(vscode, targets), refreshCommand(vscode, snapshots),
    vscode.commands.registerCommand('reviewFlow.collapseAll', () => collapseChanges?.()));
  registerContextView(context, vscode, git, targets, snapshots);
  registerFlowView(context, vscode, git, snapshots, comments);
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  const scripts = vscode.Uri.joinPath(context.extensionUri, 'out', 'media');
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('local.reviewChanges', {
    async resolveWebviewView(view, _context, token) {
      const web = view.webview;
      web.options = { enableScripts: true, localResourceRoots: [media, scripts] };
      const asset = (name: string, dir = media) => web.asWebviewUri(vscode.Uri.joinPath(dir, name));
      const nonce = randomBytes(16).toString('hex');
      const icons = await loadIcons(vscode, web, media).catch(error => {
        console.warn('Review Flow: icon theme unavailable', error);
        return undefined;
      });
      if (token.isCancellationRequested) return;
      const changes = register(view, git, vscode, icons, comments, snapshots);
      collapseChanges = changes.collapseAll;
      web.html = `<!doctype html>
<html lang="en"><head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${web.cspSource}; img-src ${web.cspSource}; script-src 'nonce-${nonce}'">
<link rel="stylesheet" href="${asset('tree.css')}">
</head><body>
<div id="message" class="status-message" role="status"></div>
<div id="tree" class="change-tree" role="tree" aria-label="Review Changes"></div>
<script nonce="${nonce}" src="${asset('tree.js', scripts)}"></script>
</body></html>`;
    }
  }));
}

function countThreads(row: TreeRow, counts: Map<string, number>): number {
  row.threads = row.children
    ? row.children.reduce((sum, child) => sum + countThreads(child, counts), 0)
    : counts.get(row.id) ?? 0;
  return row.threads;
}

// Resolve the file id for an editor URI, following rename original paths.
function fileId(files: Map<string, FileNode>, uri: TextEditor['document']['uri']) {
  if (!files.has(uri.fsPath) && uri.scheme === 'git') {
    // The original side of a rename uses the old path.
    for (const [path, node] of files) {
      if (node.change.originalUri?.fsPath === uri.fsPath) return path;
    }
  }
  return uri.fsPath;
}

// Find the tracked entry that owns an editor URI.
function activeEntry(entries: Map<string, Entry>, uri: TextEditor['document']['uri']) {
  if (!['file', 'git'].includes(uri.scheme)) return;
  for (const entry of entries.values()) {
    const { files, target } = entry;
    const wrongScheme = target && uri.scheme !== 'git';
    const wrongFragment = uri.fragment?.startsWith('review-') && uri.fragment !== targetFragment(target);
    if (!files || wrongScheme || wrongFragment) continue;
    const id = fileId(files, uri);
    if (files.has(id)) return { entry, id };
  }
}

// Post the current change tree and target list to the webview.
function renderEntries(view: WebviewView, entries: Map<string, Entry>, comments: Comments | undefined, vscode: typeof import('vscode'), follow: (editor?: TextEditor) => void) {
  const all = [...entries.values()];
  if (all.some(entry => entry.error === undefined)) return;
  const roots = all.map(e => e.tree).filter(row => row !== undefined);
  const error = all.some(e => e.error);
  if (comments) for (const root of roots) countThreads(root, comments.counts);
  const showFolderIndicators = vscode.workspace.getConfiguration('reviewFlow').get('showFolderIndicators', false);
  const targets = [...entries].map(([root, entry]) => ({
    root, name: entry.rootName, label: labelFor(entry.target), base: entry.target?.base, tip: entry.target?.tip
  }));
  view.webview.postMessage({ roots, targets, error, showFolderIndicators });
  follow(vscode.window.activeTextEditor);
}

// Build the entry state and render/update logic for the change tree.
function createEntryView(view: WebviewView, git: Git, vscode: typeof import('vscode'), icons: Icons | undefined, comments: Comments | undefined, snapshots: Snapshots) {
  const entries = new Map<string, Entry>();
  let ready = false;
  let lastActive: string | undefined;
  let unsubscribe: (() => void) | undefined;

  function follow(editor?: TextEditor) {
    if (!ready || !view.visible) return;
    const match = editor && activeEntry(entries, editor.document.uri);
    const id = match?.id;
    if (id && id !== lastActive) view.webview.postMessage({ activeFile: id });
    lastActive = id;
  }

  function render() {
    if (!ready || !view.visible) return;
    renderEntries(view, entries, comments, vscode, follow);
  }

  function update(shared: Map<string, Snapshot>) {
    for (const path of entries.keys()) if (!shared.has(path)) entries.delete(path);
    for (const [path, { root, files, error, target }] of shared) {
      if (files && entries.get(path)?.files === files) continue;
      if (entries.get(path)?.target !== target) lastActive = undefined;
      const tree = root?.children.size ? serialize(root, path, icons) : undefined;
      entries.set(path, { error, files, tree, target, rootName: root?.name });
    }
    render();
  }

  function visibility() {
    if (view.visible && ready) {
      unsubscribe ??= snapshots.subscribe(update);
      return;
    }
    unsubscribe?.();
    unsubscribe = undefined;
    entries.clear();
    lastActive = undefined;
  }

  function receive(message: TreeAction) {
    if (message.type === 'ready') {
      ready = true;
      lastActive = undefined;
      if (unsubscribe) render();
      else visibility();
    } else if (message.type === 'open' && view.visible) {
      const target = entries.get(message.root)?.target;
      if (message.tip !== target?.tip || message.base !== target?.base) return;
      return openReview(entries, message, git, vscode).catch(error =>
        vscode.window.showErrorMessage('Review Flow: ' + error.message));
    }
  }

  return { entries, follow, render, update, visibility, receive, dispose() { unsubscribe?.(); }, setReady(value: boolean) { ready = value; } };
}

function register(view: WebviewView, git: Git, vscode: typeof import('vscode'), icons?: Icons, comments?: Comments, sharedSnapshots?: Snapshots) {
  const snapshots = sharedSnapshots ?? createSnapshots(git);
  const state = createEntryView(view, git, vscode, icons, comments, snapshots);

  const listeners = [view.onDidChangeVisibility(state.visibility), view.webview.onDidReceiveMessage(state.receive),
    vscode.window.onDidChangeActiveTextEditor(state.follow),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('reviewFlow.showFolderIndicators')) state.render();
    })];
  if (comments) listeners.push(comments.onChange(state.render));
  view.onDidDispose(() => {
    if (!sharedSnapshots) snapshots.dispose();
    for (const listener of listeners) listener.dispose();
  });

  return { collapseAll: () => {
    if (view.visible) view.webview.postMessage({ type: 'collapseAll' });
  } };
}

export { activate, register, refreshCommand, serialize };
