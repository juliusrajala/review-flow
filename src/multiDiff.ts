import { createHash } from 'node:crypto';
import { realpath } from 'node:fs/promises';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import type { Range, Tab, Uri } from 'vscode';
import type { Git } from './git.ts';
import type { Entry } from './extension.ts';
import type { TreeAction } from './contracts.ts';
import type { Snapshot } from './snapshots.ts';
import type { Call } from './reviewFlow.ts';
import type { FileNode } from './review.ts';
import { tipUri, type Targets } from './targets.ts';
import { functionName } from './reviewFlow.ts';

type VSCode = typeof import('vscode');
type Files = Map<string, FileNode>;
const untrackedBadges = new Set(['U', 'A']);
interface Diff {
  title: string;
  resources: ReturnType<typeof resource>[];
  multiDiffSourceUri: Uri;
}
interface SymbolInfo {
  name: string;
  range?: Range;
  location?: { range: Range };
  children?: SymbolInfo[];
}

function modifiedUri(node: FileNode, git: Git) {
  return node.target ? tipUri(git, node.change.uri, node.target) : node.change.uri;
}

function resource(node: FileNode, git: Git): { originalUri?: Uri; modifiedUri?: Uri } {
  const { uri, originalUri } = node.change;
  if (untrackedBadges.has(node.badge)) return { modifiedUri: modifiedUri(node, git) };
  const original = git.toGitUri(originalUri ?? uri, node.head!);
  if (node.badge === 'D') return { originalUri: original };
  return { originalUri: original, modifiedUri: modifiedUri(node, git) };
}

function single(node: FileNode, git: Git, vscode: VSCode, range?: Range) {
  const { originalUri, modifiedUri } = resource(node, git);
  const options = range ? [{ selection: range }] : [];
  if (!originalUri || !modifiedUri) return vscode.commands.executeCommand('vscode.open', modifiedUri ?? originalUri, ...options);
  const title = node.target?.label ?? 'HEAD ↔ Working Tree';
  return vscode.commands.executeCommand('vscode.diff', originalUri, modifiedUri, node.name + ' (' + title + ')', ...options);
}

// VS Code does not expose the multi-diff source URI on Tab. Track the tab
// returned to the foreground by our own open command, not tabs by title alone.
const reviewTabs = new WeakMap<Tab, string>();

function rememberTab(vscode: VSCode, root: string, title: string) {
  const tab = vscode.window?.tabGroups?.activeTabGroup.activeTab;
  if (!tab?.label.startsWith(title)) return;
  if (tab.input && typeof tab.input === 'object' && 'textDiffs' in tab.input) reviewTabs.set(tab, root);
}

export function closeReviewsOnTargetChange(vscode: VSCode, targets: Targets) {
  const groups = vscode.window.tabGroups;
  return targets.onChange(async repo => {
    const tabs = groups.all.flatMap(group => group.tabs.filter(tab =>
      !tab.isDirty && reviewTabs.get(tab) === repo.rootUri.fsPath));
    if (!tabs.length) return;
    try {
      await groups.close(tabs, true);
    } catch (error) {
      console.warn('Review Flow: cannot close the previous review', error);
    }
  });
}

// A Git refresh replaces the file map. Do not retain old snapshots.
const snapshots = new WeakMap<Files, Diff>();

function buildDiff(root: string, files: Files, scope: string, git: Git, vscode: VSCode, deletion?: FileNode): Diff {
  const full = scope === root && !deletion;
  const cached = full && snapshots.get(files);
  if (cached) return cached;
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
function editorRange(range: Range) {
  return {
    startLineNumber: range.start.line + 1, startColumn: (range.start.character ?? 0) + 1,
    endLineNumber: range.end.line + 1, endColumn: (range.end.character ?? 0) + 1
  };
}

async function openDiff(root: string, files: Files, scope: string, node: FileNode | undefined, git: Git, vscode: VSCode, range?: Range) {
  const deletion = node?.badge === 'D' ? node : undefined;
  const diff = buildDiff(root, files, scope, git, vscode, deletion);
  if (!diff.resources.length) return;
  const reveal: { modifiedUri: Uri; range?: ReturnType<typeof editorRange> } | undefined = node && !deletion
    ? { modifiedUri: modifiedUri(node, git), ...(range ? { range: editorRange(range) } : {}) }
    : undefined;
  let result;
  try {
    result = await vscode.commands.executeCommand('_workbench.openMultiDiffEditor', { ...diff, reveal });
  } catch (error) {
    console.warn('Review Flow: multi-diff unavailable', error);
    if (node) return single(node, git, vscode, range);
    return vscode.window.showWarningMessage('Cannot open a continuous diff. Use Shift+click to open one file.');
  }
  rememberTab(vscode, root, diff.title);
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

async function openReview(entries: Map<string, Entry>, { id, root, singleFile }: Extract<TreeAction, { type: 'open' }>, git: Git, vscode: VSCode) {
  if (typeof id !== 'string') return;
  for (const entry of entries.values()) {
    if (!entry.files || !entry.tree || entry.tree.id !== root) continue;
    const node = entry.files.get(id);
    if (singleFile && node) return single(node, git, vscode);
    if (!node && id !== root && !(id.endsWith('/') && id.startsWith(root + '/'))) continue;
    return openDiff(root, entry.files, node ? root : id, node, git, vscode);
  }
}

function symbolRange(symbol: SymbolInfo) {
  // DocumentSymbol.range contains the full function. selectionRange contains
  // only its name. SymbolInformation uses location.range instead.
  return symbol.range ?? symbol.location?.range;
}

function toVscodeRange(vscode: VSCode, range: Pick<Range, 'start' | 'end'>) {
  if (range instanceof vscode.Range) return range;
  return new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character);
}

async function verifyFlowSymbol(node: Call, uri: Uri, vscode: VSCode) {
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
  function find(items: SymbolInfo[]): Range | undefined {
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

function insideCheckout(root: string, path: string) {
  const rel = relative(root, path);
  return rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel);
}

interface FlowTarget {
  node: Call;
  snapshot: Snapshot;
  path: string;
  change?: FileNode;
  git: Git;
  vscode: VSCode;
}

function removedUri({ snapshot, change, git }: FlowTarget) {
  const head = snapshot.head ?? null;
  if (!change || untrackedBadges.has(change.badge)) throw Error('The removed flow target has no original revision.');
  if (!head) throw Error('No reviewed HEAD is available for removed lines.');
  return git.toGitUri(change.change.originalUri ?? change.change.uri, head);
}

function comparisonUri({ node, snapshot, path, change, git, vscode }: FlowTarget) {
  if (node.change !== 'context' && (!change || change.badge === 'D')) throw Error('No matching change in this comparison.');
  return tipUri(git, vscode.Uri.file(path), snapshot.target!);
}

async function workingUri({ node, snapshot, path, change, vscode }: FlowTarget) {
  // Check the physical target, but use the same URI as Git and the editor.
  const root = await realpath(snapshot.rootPath);
  let actual;
  try { actual = await realpath(path); } catch { throw Error('Flow target no longer exists: ' + node.file); }
  if (!insideCheckout(root, actual)) throw Error('Flow target leaves the checkout through a symlink.');
  if (node.change !== 'context' && !change) throw Error('The flow target is no longer changed.');
  return vscode.Uri.file(path);
}

function flowUri(target: FlowTarget) {
  const { node, snapshot } = target;
  if (node.change === 'removed') return removedUri(target);
  if (snapshot.target) return comparisonUri(target);
  return workingUri(target);
}

async function resolveFlowTarget(node: Call, snapshot: Snapshot, git: Git, vscode: VSCode) {
  const head = snapshot.head ?? null;
  if (node.stale || node.tip !== snapshot.target?.tip || (node.base !== undefined && node.base !== head)) throw Error('The flow report is stale. Publish it again.');
  const path = resolve(snapshot.rootPath, node.file);
  if (!insideCheckout(snapshot.rootPath, path)) throw Error('Flow target is outside the checkout.');
  const change = snapshot.files?.get(path);
  const uri = await flowUri({ node, snapshot, path, change, git, vscode });
  const doc = await vscode.workspace.openTextDocument(uri);
  const last = node.endLine ?? node.line;
  if (last > doc.lineCount) throw Error('The flow line range is stale.');
  const range = await verifyFlowSymbol(node, uri, vscode) ?? new vscode.Range(node.line - 1, 0, last - 1, 0);
  return { uri, range, change, original: node.change === 'removed' };
}

async function openFlowNode(node: Call, snapshot: Snapshot, git: Git, vscode: VSCode, isCurrent: () => boolean = () => true) {
  const target = await resolveFlowTarget(node, snapshot, git, vscode);
  if (!isCurrent()) return;
  if (target.original || node.change === 'context') {
    return vscode.commands.executeCommand('vscode.open', target.uri, { selection: target.range });
  }
  return openDiff(snapshot.rootPath, snapshot.files!, snapshot.rootPath, target.change, git, vscode, target.range);
}

export { openReview, openFlowNode, resolveFlowTarget };
