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
      item.tooltip = 'The review changed. Use Refresh Flow in the view header or ask the agent to publish it again.';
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

function registerFlowView(context, vscode, git, snapshots, comments) {
  const changed = new vscode.EventEmitter();
  const states = new Map();
  const fingerprintBaselines = new Map();
  let unsubscribe;
  let navigation = 0;
  const reportError = error => vscode.window.showErrorMessage('Review Flow: ' + error.message);

  function staleStates() {
    return [...states].filter(([, state]) => state.flows.some(flow => flow.stale));
  }

  function updateClearAction() {
    vscode.commands.executeCommand('setContext', 'reviewFlow.hasStaleReport', staleStates().length > 0);
  }

  function update(state, snapshot) {
    // Git status runs frequently. Reuse the tree until the report or target changes.
    if (state.report === undefined || snapshot.error === undefined) return;
    const fingerprints = snapshot.fingerprints;
    const serialized = JSON.stringify(state.report);
    const reportChanged = state.renderedReport !== undefined && serialized !== state.renderedReport;
    const previous = reportChanged ? undefined : fingerprintBaselines.get(snapshot.rootPath);
    const contentStale = !!previous && !!fingerprints &&
      [...fingerprints].some(([path, fingerprint]) => fingerprint !== previous.get(path));
    if (!contentStale && state.head === snapshot.head && !reportChanged && state.error === snapshot.error) return;
    state.head = snapshot.head;
    state.error = snapshot.error;
    state.rendered = state.report;
    state.renderedReport = serialized;
    if (fingerprints) fingerprintBaselines.set(snapshot.rootPath, fingerprints);
    if (reportChanged) {
      for (const call of state.calls ?? []) delete call.validationError;
    }
    const { flows, calls } = buildFlowTree(state.report, snapshot, contentStale);
    state.flows = flows;
    state.calls = calls;
    changed.fire();
    updateClearAction();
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
    updateClearAction();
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

  function setWarning(row, error) {
    row.validationError = error.message ?? String(error);
    changed.fire();
  }

  function clearWarning(row) {
    if (!row.validationError) return;
    delete row.validationError;
    changed.fire();
  }

  async function targetFor(row) {
    try {
      const target = await resolveFlowTarget(row, current(row), git, vscode);
      clearWarning(row);
      return target;
    } catch (error) {
      setWarning(row, error);
      throw error;
    }
  }

  async function open(row) {
    // A symbol provider can finish after the user selects a different call.
    const request = ++navigation;
    try {
      const snapshot = current(row);
      await openFlowNode(row, snapshot, git, vscode, () =>
        request === navigation && states.get(row.root)?.calls?.has(row));
      clearWarning(row);
    } catch (error) {
      setWarning(row, error);
      throw error;
    }
  }

  async function selectStaleState() {
    const stale = staleStates();
    if (!stale.length) throw Error('No stale Review Flow report.');
    if (stale.length === 1) return stale[0];
    const picked = await vscode.window.showQuickPick(stale.map(([path, current]) => ({
      label: basename(path), description: labelFor(current.snapshot.target), detail: path, root: path
    })), { title: 'Select the stale Review Flow report to clear' });
    return picked && stale.find(([path]) => path === picked.root);
  }

  async function clear() {
    const selected = await selectStaleState();
    if (!selected) return;
    const [root, state] = selected;
    const snapshot = snapshots.entries.get(root);
    if (states.get(root) !== state || snapshot !== state.snapshot || !state.flows.some(flow => flow.stale)) {
      throw Error('The review changed. Try again.');
    }
    await snapshot.store.clearFlow();
  }

  async function comment(row) {
    await targetFor(row);
    let text = await vscode.window.showInputBox({ prompt: 'Comment on ' + row.symbol, placeHolder: 'Local review comment' });
    for (let attempt = 0; text?.trim() && attempt < 2; attempt++) {
      try {
        const target = await targetFor(row);
        if (target.original) throw Error('Comment on the modified side of the comparison.');
        return await comments.addFlow({ uri: target.uri, root: row.root, flow: { ...flowContext(row), range: {
          start: target.range.start.line + 1,
          end: target.range.end.line + 1
        } }, text });
      } catch (error) {
        if (attempt === 1) throw error;
        text = await vscode.window.showInputBox({
          prompt: 'Comment not saved. Review the target and retry.', value: text
        });
      }
    }
  }

  function stop() {
    unsubscribe?.();
    unsubscribe = undefined;
    for (const state of states.values()) state.watcher?.close();
    states.clear();
    fingerprintBaselines.clear();
    updateClearAction();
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
    command('reviewFlow.refreshFlow', clear),
    command('reviewFlow.comment', comment));
  updateClearAction();
  if (tree.visible) visibility(tree);
  return { provider };
}

module.exports = { registerFlowView };
