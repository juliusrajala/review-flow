const { basename, join } = require('node:path');
const { labelFor } = require('./targets');
const { buildFlowTree, flowContext, functionName } = require('./reviewFlow');
const { openFlowNode, resolveFlowTarget } = require('./multiDiff');

const markers = { added: '+ ', modified: '~ ', removed: '− ', context: '' };

// Only create VS Code items for rows that the native tree requests.
function treeItem(row, vscode) {
  const { Expanded, Collapsed, None } = vscode.TreeItemCollapsibleState;
  if (!row.symbol) {
    const item = new vscode.TreeItem(row.title, row.children?.length ? Expanded : None);
    item.id = row.id;
    item.tooltip = row.tooltip;
    if (row.stale) {
      item.iconPath = new vscode.ThemeIcon('warning');
      item.description = 'Stale';
      item.tooltip = 'The review changed. Ask the agent to publish this flow again.';
    }
    if (row.kind === 'repository') item.iconPath = vscode.ThemeIcon.Folder;
    return item;
  }
  const label = markers[row.change] + functionName(row.symbol) + '()';
  const state = !row.children.length ? None : row.path.length === 2 ? Expanded : Collapsed;
  const item = new vscode.TreeItem(label, state);
  item.id = row.id;
  item.description = basename(row.file);
  item.resourceUri = vscode.Uri.file(join(row.root, row.file));
  item.iconPath = vscode.ThemeIcon.File;
  const lines = row.endLine > row.line ? `${row.line}–${row.endLine}` : row.line;
  item.tooltip = [row.description, `${row.symbol} · ${lines}`, row.stale && 'Stale report'].filter(Boolean).join('\n');
  if (!row.stale) {
    item.command = { command: 'reviewFlow.open', title: 'Open Flow Call', arguments: [row] };
    item.contextValue = row.change === 'removed' ? 'removedFlowNode' : 'flowNode';
  }
  return item;
}

function registerFlowView(context, vscode, git, snapshots, comments) {
  const changed = new vscode.EventEmitter();
  const states = new Map();
  let unsubscribe;
  let navigation = 0;
  const reportError = error => vscode.window.showErrorMessage('Review Flow: ' + error.message);

  function update(state, snapshot) {
    // Git status runs frequently. Only the base commit and report change the call tree.
    if (state.report === undefined || snapshot.error === undefined) return;
    if (state.head === snapshot.head && state.report === state.rendered && state.error === snapshot.error) return;
    state.head = snapshot.head;
    state.error = snapshot.error;
    state.rendered = state.report;
    const { flows, calls } = buildFlowTree(state.report, snapshot);
    state.flows = flows;
    state.calls = calls;
    changed.fire();
  }

  function subscribe(entries) {
    const single = entries.size === 1 ? entries.values().next().value : undefined;
    const description = single?.target ? labelFor(single.target) : undefined;
    if (tree.description !== description) tree.description = description;
    for (const [root, state] of states) {
      if (entries.has(root) && entries.get(root) === state.snapshot) continue;
      state.watcher?.close();
      states.delete(root);
      changed.fire();
    }
    for (const [root, snapshot] of entries) {
      const existing = states.get(root);
      if (existing) {
        update(existing, snapshot);
        continue;
      }
      if (snapshot.error === undefined) continue;
      if (!snapshot.store) {
        states.set(root, { snapshot, error: true, flows: [] });
        changed.fire();
        continue;
      }
      const state = { flows: [], snapshot };
      states.set(root, state);
      const report = error => {
        if (states.get(root) !== state) return;
        state.report = null;
        update(state, snapshot);
        reportError(error);
      };
      // The watcher reads the initial value after it starts listening.
      state.watcher = snapshot.store.onFlowChange(value => {
        if (states.get(root) !== state) return;
        state.report = value;
        update(state, snapshot);
      }, report);
    }
  }

  function roots() {
    if (!states.size) return snapshots.entries.size ? [] : [{ id: 'empty', title: 'No Git checkout is open.' }];
    const rows = [];
    for (const [root, state] of states) {
      if (state.error) rows.push({ id: 'error:' + root, title: `Cannot load Git changes for ${basename(root)}.` });
      else if (states.size === 1) rows.push(...state.flows);
      else if (state.flows.length) rows.push({ id: 'repo:' + root, kind: 'repository', title: basename(root) + ' · ' + labelFor(state.snapshot.target), children: state.flows });
    }
    if (rows.length) return rows;
    if ([...states.values()].some(state => state.rendered === undefined)) return [];
    return [{ id: 'empty', title: 'No Review Flow report', tooltip: 'Ask the agent to publish a report with review_publish_flow.' }];
  }

  function current(row) {
    const state = states.get(row?.root);
    const snapshot = snapshots.entries.get(row?.root);
    if (!snapshot || snapshot.error || !state?.calls?.has(row)) throw Error('The review changed. Select the call again.');
    return snapshot;
  }

  async function open(row) {
    // A symbol provider can finish after the user selects a different call.
    const request = ++navigation;
    const snapshot = current(row);
    await openFlowNode(row, snapshot, git, vscode, () =>
      request === navigation && states.get(row.root)?.calls?.has(row));
  }

  async function comment(row) {
    current(row);
    const text = await vscode.window.showInputBox({ prompt: 'Comment on ' + row.symbol, placeHolder: 'Local review comment' });
    if (!text?.trim()) return;
    const target = await resolveFlowTarget(row, current(row), git, vscode);
    current(row);
    if (target.original) throw Error('Comment on the modified side of the comparison.');
    await comments.addFlow({ uri: target.uri, root: row.root, flow: flowContext(row), text });
  }

  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    for (const state of states.values()) state.watcher?.close();
    states.clear();
  }
  function visibility({ visible }) {
    if (!visible) return stop();
    unsubscribe ??= snapshots.subscribe(subscribe);
  }
  const provider = {
    onDidChangeTreeData: changed.event,
    getTreeItem: row => treeItem(row, vscode),
    getChildren: row => row ? row.children ?? [] : roots()
  };
  const tree = vscode.window.createTreeView('local.reviewFlow', { treeDataProvider: provider, showCollapseAll: true });
  const command = (name, action) => vscode.commands.registerCommand(name, async row => {
    try { await action(row); } catch (error) { vscode.window.showWarningMessage('Review Flow: ' + error.message); }
  });
  context.subscriptions.push(tree, tree.onDidChangeVisibility(visibility), { dispose: stop }, changed,
    command('reviewFlow.open', open),
    command('reviewFlow.comment', comment));
  if (tree.visible) visibility(tree);
  return { provider };
}

module.exports = { registerFlowView };
