const { createHash } = require('node:crypto');

function resource(node, git) {
  const { uri, originalUri } = node.change;
  if (node.badge === 'U' || node.badge === 'A') return { modifiedUri: uri };
  const original = git.toGitUri(originalUri ?? uri, node.head);
  if (node.badge === 'D') return { originalUri: original };
  return { originalUri: original, modifiedUri: uri };
}

function single(node, git, vscode) {
  const { originalUri, modifiedUri } = resource(node, git);
  if (!originalUri || !modifiedUri) return vscode.commands.executeCommand('vscode.open', modifiedUri ?? originalUri);
  return vscode.commands.executeCommand('vscode.diff', originalUri, modifiedUri, node.name + ' (HEAD ↔ Working Tree)');
}

// A Git refresh replaces the file map. Do not retain old snapshots.
const snapshots = new WeakMap();

function buildDiff(entry, scope, git, vscode, deletion) {
  const full = scope === entry.tree.id && !deletion;
  if (full && snapshots.has(entry.files)) return snapshots.get(entry.files);
  const prefix = scope.endsWith('/') ? scope : scope + '/';
  const resources = [];
  for (const [path, node] of entry.files) {
    if (!path.startsWith(prefix)) continue;
    const pair = resource(node, git);
    // VS Code can only reveal a modified URI. Put the selected deletion first.
    if (node === deletion) resources.unshift(pair);
    else resources.push(pair);
  }
  // Reuse the tab unless its file list or base revision changed.
  const key = createHash('sha256').update(JSON.stringify([scope, resources])).digest('hex');
  const label = scope === entry.tree.id ? entry.tree.name : scope.slice(entry.tree.id.length + 1, -1);
  const diff = { title: 'Review: ' + label, resources,
    multiDiffSourceUri: vscode.Uri.parse('review-changes:/' + key) };
  if (full) snapshots.set(entry.files, diff);
  return diff;
}

async function openReview(entries, message, git, vscode) {
  const { id, singleFile } = message;
  if (typeof id !== 'string') return;
  for (const entry of entries.values()) {
    if (!entry.tree || entry.tree.id !== message.root) continue;
    const node = entry.files.get(id);
    if (singleFile && node) return single(node, git, vscode);
    if (!node && id !== entry.tree.id && !(id.endsWith('/') && id.startsWith(entry.tree.id + '/'))) continue;
    const deletion = node?.badge === 'D' ? node : undefined;
    const diff = buildDiff(entry, node ? entry.tree.id : id, git, vscode, deletion);
    if (!diff.resources.length) continue;
    const reveal = node && !deletion ? { modifiedUri: node.change.uri } : undefined;
    try {
      return await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', { ...diff, reveal });
    } catch (error) {
      console.warn('Review Changes: multi-diff unavailable', error);
      if (node) return single(node, git, vscode);
      return vscode.window.showWarningMessage('Cannot open a continuous diff. Use Shift+click to open one file.');
    }
  }
}

module.exports = { openReview };
