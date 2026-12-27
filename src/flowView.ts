import { basename, join } from 'node:path';
import type { ExtensionContext, TreeDataProvider } from 'vscode';
import type * as VSCode from 'vscode';
import type { Git } from './git.ts';
import type { Snapshot, Snapshots } from './snapshots.ts';
import type { Call, FlowReport } from './reviewFlow.ts';
import type { Comments } from './comments.ts';
import { labelFor } from './targets.ts';
import { buildFlowTree, flowContext, functionName } from './reviewFlow.ts';
import { openFlowNode, resolveFlowTarget } from './multiDiff.ts';
import { errorMessage } from './errors.ts';

type Row = Call | {
  id: string;
  title: string;
  kind?: 'repository';
  tooltip?: string;
  stale?: boolean;
  children?: Row[];
};

interface State {
  snapshot: Snapshot;
  flows: ReturnType<typeof buildFlowTree>['flows'];
  calls?: Set<Call>;
  report?: FlowReport | null;
  rendered?: FlowReport | null;
  renderedReport?: string;
  head?: string | null;
  error?: boolean;
  watcher?: { close(): void };
}

const markers = { added: '+ ', modified: '~ ', removed: '− ', context: '' };

// The pieces registerFlowView shares between its sub-registrations.
interface ViewContext {
  vscode: typeof import('vscode');
  git: Git;
  snapshots: Snapshots;
  comments: Comments;
  changed: VSCode.EventEmitter<void>;
  states: Map<string, State>;
  reportError: (error: unknown) => void;
  setWarning: (row: Call, error: unknown) => void;
  clearWarning: (row: Call) => void;
}

// Resolve the flow target for a row and refresh the warning state.
async function resolveTarget(view: ViewContext, row: Call): Promise<Awaited<ReturnType<typeof resolveFlowTarget>>> {
  try {
    const state = view.states.get(row.root);
    const snapshot = view.snapshots.entries.get(row.root);
    if (!snapshot || snapshot.error || !state?.calls?.has(row)) throw Error('The review changed. Select the call again.');
    const target = await resolveFlowTarget(row, snapshot, view.git, view.vscode);
    view.clearWarning(row);
    return target;
  } catch (error) {
    view.setWarning(row, error);
    throw error;
  }
}

function messageItem(row: Extract<Row, { title: string }>, vscode: typeof import('vscode')) {
  const { Expanded, None } = vscode.TreeItemCollapsibleState;
  const item = new vscode.TreeItem(row.title, row.children?.length ? Expanded : None);
  item.id = row.id;
  item.tooltip = row.tooltip;
  if (row.kind === 'repository') item.iconPath = vscode.ThemeIcon.Folder;
  if (row.stale) {
    item.iconPath = new vscode.ThemeIcon('warning');
    item.description = 'Stale';
    item.tooltip = 'The review changed. Use Refresh Flow in the view header or ask the agent to publish it again.';
  }
  return item;
}

// Only create VS Code items for rows that the native tree requests.
function treeItem(row: Row, vscode: typeof import('vscode')) {
  const { Expanded, Collapsed, None } = vscode.TreeItemCollapsibleState;
  if (!('symbol' in row)) return messageItem(row, vscode);
  const label = markers[row.change] + functionName(row.symbol) + '()';
  const state = !row.children.length ? None : row.path.length === 2 ? Expanded : Collapsed;
  const item = new vscode.TreeItem(label, state);
  item.id = row.id;
  item.description = basename(row.file);
  item.resourceUri = vscode.Uri.file(join(row.root, row.file));
  item.iconPath = vscode.ThemeIcon.File;
  const lines = row.endLine > row.line ? `${row.line}–${row.endLine}` : row.line;
  item.tooltip = [row.description, `${row.symbol} · ${lines}`, row.stale && 'Stale report', row.validationError].filter(Boolean).join('\n');
  if (row.validationError) {
    item.iconPath = new vscode.ThemeIcon('warning');
    item.description = basename(row.file) + ' · Invalid';
  }
  if (!row.stale) {
    item.command = { command: 'reviewFlow.open', title: 'Open Flow Call', arguments: [row] };
    item.contextValue = row.change === 'removed' ? 'removedFlowNode' : 'flowNode';
  }
  return item;
}

// Rebuild the flow rows for one checkout when its report or target changes.
function applyUpdate(view: ViewContext, state: State, snapshot: Snapshot, baselines: Map<string, Map<string, string | null>>, updateClearAction: () => void) {
  // Git status runs frequently. Reuse the tree until the report or target changes.
  if (state.report === undefined || snapshot.error === undefined) return;
  const fingerprints = snapshot.fingerprints;
  const serialized = JSON.stringify(state.report);
  const reportChanged = state.renderedReport !== undefined && serialized !== state.renderedReport;
  const previous = reportChanged ? undefined : baselines.get(snapshot.rootPath);
  const contentStale = !!previous && !!fingerprints &&
    [...fingerprints].some(([path, fingerprint]) => fingerprint !== previous.get(path));
  if (!contentStale && state.head === snapshot.head && !reportChanged && state.error === snapshot.error) return;
  state.head = snapshot.head;
  state.error = snapshot.error;
  state.rendered = state.report;
  state.renderedReport = serialized;
  if (fingerprints) baselines.set(snapshot.rootPath, fingerprints);
  if (reportChanged) {
    for (const call of state.calls ?? []) delete call.validationError;
  }
  const { flows, calls } = buildFlowTree(state.report, snapshot, contentStale);
  state.flows = flows;
  state.calls = calls;
  view.changed.fire();
  updateClearAction();
}

// Reconcile the tracked checkouts with the latest snapshot set.
function syncStates(view: ViewContext, entries: Map<string, Snapshot>, tree: { description?: string }, baselines: Map<string, Map<string, string | null>>, updateClearAction: () => void) {
  const single = entries.size === 1 ? entries.values().next().value : undefined;
  const description = single?.target ? labelFor(single.target) : undefined;
  if (tree.description !== description) tree.description = description;
  for (const [root, state] of view.states) {
    if (entries.has(root) && entries.get(root) === state.snapshot) continue;
    state.watcher?.close();
    view.states.delete(root);
    view.changed.fire();
  }
  for (const [root, snapshot] of entries) {
    const existing = view.states.get(root);
    if (existing) {
      applyUpdate(view, existing, snapshot, baselines, updateClearAction);
      continue;
    }
    if (snapshot.error === undefined) continue;
    if (!snapshot.store) {
      view.states.set(root, { snapshot, error: true, flows: [] });
      view.changed.fire();
      continue;
    }
    const state: State = { flows: [], snapshot };
    view.states.set(root, state);
    const report = (error: unknown) => {
      if (view.states.get(root) !== state) return;
      state.report = null;
      applyUpdate(view, state, snapshot, baselines, updateClearAction);
      view.reportError(error);
    };
    // The watcher reads the initial value after it starts listening.
    state.watcher = snapshot.store.onFlowChange(value => {
      if (view.states.get(root) !== state) return;
      state.report = value;
      applyUpdate(view, state, snapshot, baselines, updateClearAction);
    }, report);
  }
  updateClearAction();
}

// Build the top-level rows shown in the tree.
function treeRoots(view: ViewContext): Row[] {
  const { states, snapshots } = view;
  if (!states.size) return snapshots.entries.size ? [] : [{ id: 'empty', title: 'No Git checkout is open.' }];
  const rows: Row[] = [];
  for (const [root, state] of states) {
    if (state.error) rows.push({ id: 'error:' + root, title: `Cannot load Git changes for ${basename(root)}.` });
    else if (states.size === 1) rows.push(...state.flows);
    else if (state.flows.length) rows.push({ id: 'repo:' + root, kind: 'repository', title: basename(root) + ' · ' + labelFor(state.snapshot.target), children: state.flows });
  }
  if (rows.length) return rows;
  if ([...states.values()].some(state => state.rendered === undefined)) return [];
  return [{ id: 'empty', title: 'No Review Flow report', tooltip: 'Ask the agent to publish a report with review_publish_flow.' }];
}

// Open the editor for a flow call and guard against a stale selection.
async function openCall(view: ViewContext, row: Call, navigation: { value: number }) {
  // A symbol provider can finish after the user selects a different call.
  const request = ++navigation.value;
  try {
    const state = view.states.get(row.root);
    const snapshot = view.snapshots.entries.get(row.root);
    if (!snapshot || snapshot.error || !state?.calls?.has(row)) throw Error('The review changed. Select the call again.');
    await openFlowNode(row, snapshot, view.git, view.vscode, () =>
      request === navigation.value && !!view.states.get(row.root)?.calls?.has(row));
    view.clearWarning(row);
  } catch (error) {
    view.setWarning(row, error);
    throw error;
  }
}

// Ask the user to pick a stale checkout, or return the only one.
async function pickStaleState(view: ViewContext) {
  const stale = [...view.states].filter(([, state]) => state.flows.some(flow => flow.stale));
  if (!stale.length) throw Error('No stale Review Flow report.');
  if (stale.length === 1) return stale[0];
  const picked = await view.vscode.window.showQuickPick(stale.map(entry => {
    const [path, current] = entry;
    return { label: basename(path), description: labelFor(current.snapshot.target), detail: path, root: path, entry };
  }), { title: 'Select the stale Review Flow report to clear' });
  return picked?.entry;
}

// Discard the selected stale report from its store.
async function clearStaleReport(view: ViewContext) {
  const selected = await pickStaleState(view);
  if (!selected) return;
  const [root, state] = selected;
  const snapshot = view.snapshots.entries.get(root);
  if (view.states.get(root) !== state || !snapshot?.store || snapshot !== state.snapshot || !state.flows.some(flow => flow.stale)) {
    throw Error('The review changed. Try again.');
  }
  await snapshot.store.clearFlow();
}

// Capture a local comment on a flow call, retrying once after a save failure.
async function commentCall(view: ViewContext, row: Call) {
  await resolveTarget(view, row);
  let text = await view.vscode.window.showInputBox({ prompt: 'Comment on ' + row.symbol, placeHolder: 'Local review comment' });
  for (let attempt = 0; text?.trim() && attempt < 2; attempt++) {
    try {
      const target = await resolveTarget(view, row);
      if (target.original) throw Error('Comment on the modified side of the comparison.');
      const range = {
        start: target.range.start.line + 1,
        end: target.range.end.line + 1
      };
      return await view.comments.addFlow({ uri: target.uri, root: row.root, flow: { ...flowContext(row), range }, text });
    } catch (error) {
      if (attempt === 1) throw error;
      text = await view.vscode.window.showInputBox({
        prompt: 'Comment not saved. Review the target and retry.', value: text
      });
    }
  }
}

// Register the flow tree commands and their error handling.
function registerFlowCommands(context: ExtensionContext, view: ViewContext, handlers: { open: (row: Call) => Promise<unknown>; clear: () => Promise<unknown>; comment: (row: Call) => Promise<unknown> }) {
  const { vscode } = view;
  const command = (name: string, action: (row: Call) => Promise<unknown>) => vscode.commands.registerCommand(name, async row => {
    try { await action(row); } catch (error) { vscode.window.showWarningMessage('Review Flow: ' + errorMessage(error)); }
  });
  context.subscriptions.push(
    command('reviewFlow.open', handlers.open),
    command('reviewFlow.refreshFlow', handlers.clear),
    command('reviewFlow.comment', handlers.comment));
}

function registerFlowView(context: ExtensionContext, vscode: typeof import('vscode'), git: Git, snapshots: Snapshots, comments: Comments) {
  const changed = new vscode.EventEmitter<void>();
  const states = new Map<string, State>();
  const fingerprintBaselines = new Map<string, Map<string, string | null>>();
  let unsubscribe: (() => void) | undefined;
  const navigation = { value: 0 };
  const reportError = (error: unknown) => vscode.window.showErrorMessage('Review Flow: ' + errorMessage(error));

  function staleStates() {
    return [...states].filter(([, state]) => state.flows.some(flow => flow.stale));
  }

  function updateClearAction() {
    vscode.commands.executeCommand('setContext', 'reviewFlow.hasStaleReport', staleStates().length > 0);
  }

  function setWarning(row: Call, error: unknown) {
    row.validationError = errorMessage(error);
    changed.fire();
  }

  function clearWarning(row: Call) {
    if (!row.validationError) return;
    delete row.validationError;
    changed.fire();
  }

  const view: ViewContext = { vscode, git, snapshots, comments, changed, states, reportError, setWarning, clearWarning };

  const provider: TreeDataProvider<Row> = {
    onDidChangeTreeData: changed.event,
    getTreeItem: row => treeItem(row, vscode),
    getChildren: row => row ? row.children ?? [] : treeRoots(view)
  };
  const tree = vscode.window.createTreeView('local.reviewFlow', { treeDataProvider: provider, showCollapseAll: true });

  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    for (const state of states.values()) state.watcher?.close();
    states.clear();
    fingerprintBaselines.clear();
    updateClearAction();
  }
  function visibility({ visible }: { visible: boolean }) {
    if (!visible) return stop();
    unsubscribe ??= snapshots.subscribe(entries => syncStates(view, entries, tree, fingerprintBaselines, updateClearAction));
  }

  registerFlowCommands(context, view, {
    open: row => openCall(view, row, navigation),
    clear: () => clearStaleReport(view),
    comment: row => commentCall(view, row)
  });
  context.subscriptions.push(tree, tree.onDidChangeVisibility(visibility), { dispose: stop }, changed);
  updateClearAction();
  if (tree.visible) visibility(tree);
  return { provider };
}

export { registerFlowView };
