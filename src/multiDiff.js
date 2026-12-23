const { createHash } = require('node:crypto');
const { realpath } = require('node:fs/promises');
const { basename, isAbsolute, relative, resolve } = require('node:path');
const { tipUri } = require('./targets');
const { functionName } = require('./reviewFlow');

function modifiedUri(node, git) {
  return node.target ? tipUri(git, node.change.uri, node.target) : node.change.uri;
}

function resource(node, git) {
  const { uri, originalUri } = node.change;
  if (node.badge === 'U' || node.badge === 'A') return { modifiedUri: modifiedUri(node, git) };
  const original = git.toGitUri(originalUri ?? uri, node.head);
  if (node.badge === 'D') return { originalUri: original };
  return { originalUri: original, modifiedUri: modifiedUri(node, git) };
}

function single(node, git, vscode, range) {
  const { originalUri, modifiedUri } = resource(node, git);
  const options = range ? [{ selection: range }] : [];
  if (!originalUri || !modifiedUri) return vscode.commands.executeCommand('vscode.open', modifiedUri ?? originalUri, ...options);
  const title = node.target?.label ?? 'HEAD ↔ Working Tree';
  return vscode.commands.executeCommand('vscode.diff', originalUri, modifiedUri, node.name + ' (' + title + ')', ...options);
}

// A Git refresh replaces the file map. Do not retain old snapshots.
const snapshots = new WeakMap();

function buildDiff(root, files, scope, git, vscode, deletion) {
  const full = scope === root && !deletion;
  if (full && snapshots.has(files)) return snapshots.get(files);
  const prefix = scope.endsWith('/') ? scope : scope + '/';
  const resources = [];
  for (const [path, node] of files) {
    if (!path.startsWith(prefix)) continue;
    const pair = resource(node, git);
    // VS Code can only reveal a modified URI. Put the selected deletion first.
    if (node === deletion) resources.unshift(pair);
    else resources.push(pair);
  }
  // Reuse the tab unless its file list or base revision changed.
  const key = createHash('sha256').update(JSON.stringify([scope, resources])).digest('hex');
  const label = scope === root ? basename(root) : scope.slice(root.length + 1, -1);
  const target = files.values().next().value?.target;
  const diff = { title: 'Review: ' + label + (target ? ' · ' + target.label : ''), resources,
    multiDiffSourceUri: vscode.Uri.parse('review-flow:/' + key) };
  if (full) snapshots.set(files, diff);
  return diff;
}

// This internal command takes a one-based Monaco range, not a vscode.Range.
function editorRange(range) {
  return {
    startLineNumber: range.start.line + 1, startColumn: (range.start.character ?? 0) + 1,
    endLineNumber: range.end.line + 1, endColumn: (range.end.character ?? 0) + 1
  };
}

async function openDiff(root, files, scope, node, git, vscode, range) {
  const deletion = node?.badge === 'D' ? node : undefined;
  const diff = buildDiff(root, files, scope, git, vscode, deletion);
  if (!diff.resources.length) return;
  const reveal = node && !deletion ? { modifiedUri: modifiedUri(node, git) } : undefined;
  if (range && reveal) reveal.range = editorRange(range);
  let result;
  try {
    result = await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', { ...diff, reveal });
  } catch (error) {
    console.warn('Review Flow: multi-diff unavailable', error);
    if (node) return single(node, git, vscode, range);
    return vscode.window.showWarningMessage('Cannot open a continuous diff. Use Shift+click to open one file.');
  }
  // Focus can change while VS Code opens the editor. Never move an unrelated cursor.
  if (range && reveal) {
    const editor = vscode.window.activeTextEditor;
    if (editor && editor.document.uri.toString() === reveal.modifiedUri.toString()) {
      editor.selection = new vscode.Selection(range.start, range.end);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }
  return result;
}

async function openReview(entries, { id, root, singleFile }, git, vscode) {
  if (typeof id !== 'string') return;
  for (const entry of entries.values()) {
    if (!entry.tree || entry.tree.id !== root) continue;
    const node = entry.files.get(id);
    if (singleFile && node) return single(node, git, vscode);
    if (!node && id !== root && !(id.endsWith('/') && id.startsWith(root + '/'))) continue;
    return openDiff(root, entry.files, node ? root : id, node, git, vscode);
  }
}

function symbolRange(symbol) {
  // DocumentSymbol.range contains the full function. selectionRange contains
  // only its name. SymbolInformation uses location.range instead.
  return symbol.range ?? symbol.location?.range;
}

function toVscodeRange(vscode, range) {
  if (!range) return;
  if (range instanceof vscode.Range) return range;
  return new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
}

async function verifyFlowSymbol(node, uri, vscode) {
  const name = functionName(node.symbol);
  if (!name) throw Error('Use file.js:function() for the flow symbol.');
  let symbols;
  try {
    symbols = await vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', uri);
  } catch {
    return; // A language without a symbol provider keeps the range checks below.
  }
  if (!Array.isArray(symbols) || !symbols.length) return;
  const line = node.line - 1;
  const endLine = (node.endLine ?? node.line) - 1;
  let foundName = false;
  function find(items) {
    for (const symbol of items) {
      if (symbol.name === name || symbol.name.endsWith('.' + name)) {
        foundName = true;
        const range = symbolRange(symbol);
        if (range && range.start.line <= line && range.end.line >= endLine) return range;
      }
      const child = symbol.children && find(symbol.children);
      if (child) return child;
    }
  }
  const match = find(symbols);
  if (!foundName) throw Error('The flow symbol no longer exists: ' + name);
  if (!match) throw Error('The flow line range does not contain ' + name + '. Publish the report again.');
  return toVscodeRange(vscode, match);
}

async function resolveFlowTarget(node, snapshot, git, vscode) {
  const head = snapshot.head ?? null;
  if (node.stale || node.tip !== snapshot.target?.tip || (node.base !== undefined && node.base !== head)) throw Error('The flow report is stale. Publish it again.');
  const path = resolve(snapshot.rootPath, node.file);
  const rel = relative(snapshot.rootPath, path);
  if (!rel || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) throw Error('Flow target is outside the checkout.');
  const change = snapshot.files?.get(path);
  const original = node.change === 'removed';
  let uri;
  if (original) {
    if (!change || ['A', 'U'].includes(change.badge)) throw Error('The removed flow target has no original revision.');
    if (!head) throw Error('No reviewed HEAD is available for removed lines.');
    uri = git.toGitUri(change.change.originalUri ?? change.change.uri, head);
  } else if (snapshot.target) {
    if (node.change !== 'context' && (!change || change.badge === 'D')) throw Error('No matching change in this comparison.');
    uri = tipUri(git, vscode.Uri.file(path), snapshot.target);
  } else {
    // Check the physical target, but use the same URI as Git and the editor.
    const root = await realpath(snapshot.rootPath);
    let actual;
    try { actual = await realpath(path); } catch { throw Error('Flow target no longer exists: ' + node.file); }
    const actualRel = relative(root, actual);
    if (!actualRel || actualRel === '..' || actualRel.startsWith('../') || isAbsolute(actualRel)) {
      throw Error('Flow target leaves the checkout through a symlink.');
    }
    if (node.change !== 'context' && !change) throw Error('The flow target is no longer changed.');
    uri = vscode.Uri.file(path);
  }
  const doc = await vscode.workspace.openTextDocument(uri);
  const last = node.endLine ?? node.line;
  if (last > doc.lineCount) throw Error('The flow line range is stale.');
  const range = await verifyFlowSymbol(node, uri, vscode) ?? new vscode.Range(node.line - 1, 0, last - 1, 0);
  return { uri, range, change, original };
}

async function openFlowNode(node, snapshot, git, vscode, isCurrent = () => true) {
  const target = await resolveFlowTarget(node, snapshot, git, vscode);
  if (!isCurrent()) return;
  if (target.original || node.change === 'context') {
    return vscode.commands.executeCommand('vscode.open', target.uri, { selection: target.range });
  }
  return openDiff(snapshot.rootPath, snapshot.files, snapshot.rootPath, target.change, git, vscode, target.range);
}

module.exports = { openReview, openFlowNode, resolveFlowTarget };
