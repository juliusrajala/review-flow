const { randomBytes } = require('node:crypto');
const { review } = require('./review');
const { loadIcons } = require('./icons');
const { openReview } = require('./multiDiff');

function serialize(node, id, files, icons, root = true) {
  const { name, added, removed, skipped, badge } = node;
  const row = { id, name, added, removed, skipped, badge };
  if (icons) row.icons = icons(name, !!node.children, root);
  if (node.children) {
    row.children = [...node.children.entries()]
      .sort(([, a], [, b]) => Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name))
      .map(([key, child]) => serialize(child, id.replace(/\/$/, '') + '/' + key, files, icons, false));
  } else {
    files.set(id, node);
  }
  return row;
}

function activate(context) {
  const vscode = require('vscode');
  const git = vscode.extensions.getExtension('vscode.git').exports.getAPI(1);
  const comments = require('./comments').registerComments(context, vscode, git);
  const media = vscode.Uri.joinPath(context.extensionUri, 'media');
  context.subscriptions.push(vscode.window.registerWebviewViewProvider('local.reviewChanges', {
    async resolveWebviewView(view, context, token) {
      const web = view.webview;
      web.options = { enableScripts: true, localResourceRoots: [media] };
      const asset = name => web.asWebviewUri(vscode.Uri.joinPath(media, name));
      const nonce = randomBytes(16).toString('hex');
      const icons = await loadIcons(vscode, web, media).catch(error => {
        console.warn('Review Changes: icon theme unavailable', error);
      });
      if (token.isCancellationRequested) return;
      register(view, git, vscode, icons, comments);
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

function register(view, git, vscode, icons, comments) {
  const entries = new Map();
  let ready = false;
  let lastActive;

  function follow(editor) {
    if (!ready || !view.visible) return;
    const uri = editor?.document.uri;
    if (!uri || !['file', 'git'].includes(uri.scheme)) return;
    for (const { files } of entries.values()) {
      if (!files) continue;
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
    const showFolderIndicators = vscode.workspace.getConfiguration('reviewChanges').get('showFolderIndicators', false);
    view.webview.postMessage({ roots, error, showFolderIndicators });
    follow(vscode.window.activeTextEditor);
  }

  function watch(repo) {
    if (!ready || !view.visible || repo.rootUri.scheme !== 'file') return;
    const path = repo.rootUri.fsPath;
    if (entries.has(path)) return;
    const controller = new AbortController();
    let timer, running = false, pending = false;
    const entry = { dispose() {
      controller.abort();
      clearTimeout(timer);
      listener.dispose();
    }};
    entries.set(path, entry);
    function schedule() {
      clearTimeout(timer);
      timer = setTimeout(refresh, 300);
    }
    async function refresh() {
      if (running) { pending = true; return; }
      running = true;
      try {
        const root = await review(repo, controller.signal);
        if (controller.signal.aborted) return;
        entry.files = new Map();
        entry.tree = root.children.size ? serialize(root, path, entry.files, icons) : undefined;
        entry.error = false;
      } catch (error) {
        if (controller.signal.aborted) return;
        entry.files = undefined;
        entry.tree = undefined;
        entry.error = true;
        console.error('Review Changes:', error);
      } finally {
        running = false;
      }
      if (controller.signal.aborted) return;
      render();
      if (pending) { pending = false; schedule(); }
    }
    const listener = repo.state.onDidChange(schedule);
    refresh();
  }
  function close(repo) {
    if (repo.rootUri.scheme !== 'file') return;
    const path = repo.rootUri.fsPath;
    entries.get(path)?.dispose();
    entries.delete(path);
    render();
  }
  function stop() {
    for (const entry of entries.values()) entry.dispose();
    entries.clear();
    lastActive = undefined;
  }
  function visibility() {
    if (view.visible && ready) git.repositories.forEach(watch);
    else stop();
  }
  function receive(message) {
    if (message?.type === 'ready') {
      ready = true;
      lastActive = undefined;
      visibility();
      render();
    } else if (message?.type === 'open' && view.visible) {
      return openReview(entries, message, git, vscode).catch(error =>
        vscode.window.showErrorMessage('Review Changes: ' + error.message));
    }
  }
  const listeners = [view.onDidChangeVisibility(visibility), view.webview.onDidReceiveMessage(receive),
    vscode.window.onDidChangeActiveTextEditor(follow),
    vscode.workspace.onDidChangeConfiguration(event => {
      if (event.affectsConfiguration('reviewChanges.showFolderIndicators')) render();
    }),
    git.onDidOpenRepository(watch), git.onDidCloseRepository(close)];
  if (comments) listeners.push(comments.onChange(render));
  view.onDidDispose(() => {
    stop();
    for (const listener of listeners) listener.dispose();
  });
}

module.exports = { activate, register, serialize };
