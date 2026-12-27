const { randomBytes } = require('node:crypto');
const { loadIcons } = require('./icons');
const { openReview } = require('./multiDiff');
const { registerTargets, labelFor, targetFragment } = require('./targets');
const { createSnapshots } = require('./snapshots');
const { registerFlowView } = require('./flowView');

function serialize(node, id, icons, root = true) {
  const { name, added, removed, skipped, badge } = node;
  const row = { id, name, added, removed, skipped, badge };
  if (icons) row.icons = icons(name, !!node.children, root);
  if (node.children) {
    row.children = Array.from(node.children, ([key, child]) =>
      serialize(child, id.replace(/\/$/, '') + '/' + key, icons, false));
  }
  return row;
}

function refreshCommand(vscode, snapshots) {
  return vscode.commands.registerCommand('reviewFlow.refreshChanges', async () => {
    try {
      await snapshots.refresh();
    } catch (error) {
      vscode.window.showErrorMessage('Review Flow: ' + (error.message ?? error));
    }
  });
}

function activate(context) {
  const vscode = require('vscode');
  const git = vscode.extensions.getExtension('vscode.git').exports.getAPI(1);
  const targets = registerTargets(context, vscode, git);
  const snapshots = createSnapshots(git, undefined, targets);
  const comments = require('./comments').registerComments(context, vscode, git, targets);
  let collapseChanges;
  context.subscriptions.push(snapshots, refreshCommand(vscode, snapshots),
    vscode.commands.registerCommand('reviewFlow.collapseAll', () => collapseChanges?.()));
  registerFlowView(context, vscode, git, snapshots, comments);
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('local.reviewChanges', {
    async resolveWebviewView(view, context, token) {
      const web = view.webview;
      web.options = { enableScripts: true, localResourceRoots: [media] };
      const asset = name => web.asWebviewUri(vscode.Uri.joinPath(media, name));
      const nonce = randomBytes(16).toString('hex');
      const icons = await loadIcons(vscode, web, media).catch(error => {
        console.warn('Review Flow: icon theme unavailable', error);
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
<div id="message" role="status"></div>
<div id="tree" role="tree" aria-label="Review Changes"></div>
<script nonce="${nonce}" src="${asset('tree.js')}"></script>
</body></html>`;
    }
  }));
}

function countThreads(row, counts) {
  row.threads = row.children
    ? row.children.reduce((sum, child) => sum + countThreads(child, counts), 0)
    : counts.get(row.id) ?? 0;
  return row.threads;
}

function register(view, git, vscode, icons, comments, sharedSnapshots) {
  const snapshots = sharedSnapshots ?? createSnapshots(git);
  const entries = new Map();
  let ready = false;
  let lastActive;
  let unsubscribe;

  function follow(editor) {
    if (!ready || !view.visible) return;
    const uri = editor?.document.uri;
    if (!uri || !['file', 'git'].includes(uri.scheme)) return;
    for (const { files, target } of entries.values()) {
      if (!files) continue;
      if (target && uri.scheme !== 'git') continue;
      if (uri.fragment?.startsWith('review-') && uri.fragment !== targetFragment(target)) continue;
      let id = uri.fsPath;
      if (!files.has(id) && uri.scheme === 'git') {
        // The original side of a rename uses the old path.
        for (const [path, node] of files) {
          if (node.change.originalUri?.fsPath === id) { id = path; break; }
        }
      }
      if (!files.has(id)) continue;
      if (id !== lastActive) view.webview.postMessage({ activeFile: id });
      lastActive = id;
      return;
    }
    lastActive = undefined;
  }

  function render() {
    if (!ready || !view.visible) return;
    const all = [...entries.values()];
    if (all.some(entry => entry.error === undefined)) return;
    const roots = all.map(e => e.tree).filter(Boolean);
    const error = all.some(e => e.error);
    if (comments) for (const root of roots) countThreads(root, comments.counts);
    const showFolderIndicators = vscode.workspace.getConfiguration('reviewFlow').get('showFolderIndicators', false);
    const targets = [...entries].map(([root, entry]) => ({
      root, name: entry.rootName, label: labelFor(entry.target), base: entry.target?.base, tip: entry.target?.tip
    }));
    view.webview.postMessage({ roots, targets, error, showFolderIndicators });
    follow(vscode.window.activeTextEditor);
  }

  function update(shared) {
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
  function receive(message) {
    if (message?.type === 'ready') {
      ready = true;
      lastActive = undefined;
      if (unsubscribe) render();
      else visibility();
    } else if (message?.type === 'open' && view.visible) {
      const target = entries.get(message.root)?.target;
      if (message.tip !== target?.tip || message.base !== target?.base) return;
      return openReview(entries, message, git, vscode).catch(error =>
        vscode.window.showErrorMessage('Review Flow: ' + error.message));
    }
  }
  const listeners = [view.onDidChangeVisibility(visibility), view.webview.onDidReceiveMessage(receive),
    vscode.window.onDidChangeActiveTextEditor(follow),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('reviewFlow.showFolderIndicators')) render();
    })];
  if (comments) listeners.push(comments.onChange(render));
  view.onDidDispose(() => {
    unsubscribe?.();
    if (!sharedSnapshots) snapshots.dispose();
    for (const listener of listeners) listener.dispose();
  });
  return { collapseAll: () => {
    if (view.visible) view.webview.postMessage({ type: 'collapseAll' });
  } };
}

module.exports = { activate, register, refreshCommand, serialize };
