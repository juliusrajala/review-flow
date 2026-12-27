const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerFlowView } = require('../src/flowView.ts');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

// Build the VS Code mock used by the flow view tests.
function mockVscode(commands, contexts, tree) {
  const disposable = () => ({ dispose() {} });
  return {
    EventEmitter: class { constructor() { this.event = () => disposable(); } fire() {} dispose() {} },
    TreeItem: class { constructor(label, collapsible) { this.label = label; this.collapsibleState = collapsible; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class { static File = { id: 'file' }; constructor(id) { this.id = id; } },
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    window: {
      createTreeView: () => tree,
      showErrorMessage: error => { throw Error(error); },
      showWarningMessage() {}, showInputBox: async () => undefined,
      showQuickPick: async () => undefined
    },
    commands: {
      registerCommand(name, fn) { commands.set(name, fn); return disposable(); },
      async executeCommand(name, key, value) {
        assert.equal(name, 'setContext');
        contexts.set(key, value);
      }
    }
  };
}

function fixture(t) {
  const disposable = () => ({ dispose() {} });
  const commands = new Map();
  const listeners = new Set();
  let visibility;
  let subscriber;
  let scans = 0;
  const entries = new Map([['/repo', {
    rootPath: '/repo', head: 'abc', error: false,
    files: new Map([['/repo/a.js', { name: 'a.js', badge: 'M', head: 'abc', change: { uri: { fsPath: '/repo/a.js' } } }]])
  }]]);
  const snapshots = {
    entries,
    subscribe(fn) { scans++; subscriber = fn; listeners.add(fn); fn(entries); return () => { scans--; listeners.delete(subscriber); }; }
  };
  const tree = {
    onDidChangeVisibility(fn) { visibility = fn; return disposable(); },
    dispose() { this.disposed = true; }
  };
  const contexts = new Map();
  const vscode = mockVscode(commands, contexts, tree);
  const report = { base: 'abc', flows: [{ title: 'Flow', nodes: [{
    symbol: 'a.js:call()', file: 'a.js', line: 1, endLine: 1, change: 'modified', children: []
  }] }] };
  const store = {
    loadFlow: async () => report,
    async clearFlow() {
      this.cleared = (this.cleared ?? 0) + 1;
      this.notify(null);
    },
    onFlowChange(fn) {
      this.notify = fn;
      return { ready: this.loadFlow().then(fn), close: () => { this.closed = true; } };
    }
  };
  const subscriptions = [];
  entries.get('/repo').store = store;
  const view = registerFlowView({ subscriptions }, vscode, {}, snapshots, null);
  t.after(() => subscriptions.forEach(value => value.dispose?.()));
  return { view, vscode, tree, entries, store, commands, listeners, contexts,
    visibility(event) { visibility(event); }, scans: () => scans };
}

test('flow view explains an empty report instead of rendering no rows', async t => {
  const f = fixture(t);
  f.store.loadFlow = async () => null;
  f.visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  const roots = f.view.provider.getChildren();
  assert.equal(roots.length, 1);
  assert.match(f.view.provider.getTreeItem(roots[0]).label, /No Review Flow report/);
});

test('refresh flow is available only for stale reports and preserves fresh reports', async t => {
  const f = fixture(t);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), false);
  let warning;
  f.vscode.window.showWarningMessage = message => { warning = message; };
  await f.commands.get('reviewFlow.refreshFlow')();
  assert.equal(f.store.cleared, undefined);
  assert.match(warning, /No stale Review Flow report/);
  f.visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), false);
  await f.commands.get('reviewFlow.refreshFlow')();
  assert.equal(f.store.cleared, undefined);
  f.entries.get('/repo').head = 'different';
  for (const refresh of f.listeners) refresh(f.entries);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), true);
  assert.equal(f.view.provider.getTreeItem(f.view.provider.getChildren()[0]).contextValue, undefined);
  await f.commands.get('reviewFlow.refreshFlow')();
  assert.equal(f.store.cleared, 1);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), false);
  assert.match(f.view.provider.getTreeItem(f.view.provider.getChildren()[0]).label, /No Review Flow report/);
  await f.commands.get('reviewFlow.refreshFlow')();
  assert.equal(f.store.cleared, 1);
});

test('refresh flow asks which checkout when several reports are stale', async t => {
  const f = fixture(t);
  const other = {
    rootPath: '/other', head: 'old', error: false, files: new Map(),
    store: {
      cleared: 0,
      loadFlow: async () => ({ base: 'old', flows: [{ title: 'Other', nodes: [] }] }),
      async clearFlow() { this.cleared++; this.notify(null); },
      onFlowChange(fn) { this.notify = fn; return { ready: this.loadFlow().then(fn), close() {} }; }
    }
  };
  f.entries.set('/other', other);
  f.visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  f.entries.get('/repo').head = 'new';
  other.head = 'new';
  for (const refresh of f.listeners) refresh(f.entries);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), true);
  let items;
  f.vscode.window.showQuickPick = async values => {
    items = values;
    return values.find(value => value.root === '/other');
  };
  await f.commands.get('reviewFlow.refreshFlow')();
  assert.deepEqual(items.map(item => item.root), ['/repo', '/other']);
  assert.equal(other.store.cleared, 1);
  assert.equal(f.store.cleared, undefined);
});

test('tree comments validate before input and save the resolved range', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flow-comment-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'a.js'), 'one\ntwo\nthree\nfour\nfive\nsix\nseven\n');
  const f = fixture(t);
  const uri = { fsPath: join(root, 'a.js'), scheme: 'file' };
  f.entries.clear();
  f.entries.set(root, {
    rootPath: root, head: 'abc', error: false,
    files: new Map([[uri.fsPath, { name: 'a.js', badge: 'M', change: { uri } }]]),
    store: f.store
  });
  const added = [];
  const subscriptions = [];
  const disposable = () => ({ dispose() {} });
  let visibility;
  const tree = { onDidChangeVisibility(fn) { visibility = fn; return disposable(); }, dispose() {} };
  let provider;
  f.vscode.window.createTreeView = (id, options) => { provider = options.treeDataProvider; return tree; };
  f.vscode.window.showWarningMessage = message => { f.warning = message; };
  f.vscode.window.showInputBox = async () => { f.inputRequested = true; return 'Tree comment'; };
  f.vscode.workspace = { openTextDocument: async () => ({ lineCount: 20 }) };
  f.vscode.Range = class {
    constructor(startLine, startCharacter, endLine, endCharacter) {
      this.start = { line: startLine, character: startCharacter };
      this.end = { line: endLine, character: endCharacter };
    }
  };
  f.vscode.commands.executeCommand = async command => {
    if (command === 'vscode.executeDocumentSymbolProvider') return [{
      name: 'call', range: { start: { line: 4, character: 0 }, end: { line: 6, character: 0 } }, children: []
    }];
  };
  const snapshots = {
    entries: f.entries,
    subscribe(fn) { f.listeners.add(fn); fn(f.entries); return () => f.listeners.delete(fn); }
  };
  registerFlowView({ subscriptions }, f.vscode, {}, snapshots, { addFlow: async value => added.push(value) });
  t.after(() => subscriptions.forEach(item => item?.dispose?.()));
  visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  const row = provider.getChildren()[0].children[0];
  row.line = 5;
  row.endLine = 5;
  await f.commands.get('reviewFlow.comment')(row);
  assert.equal(f.warning, undefined);
  assert.equal(f.inputRequested, true);
  assert.equal(added.length, 1);
  assert.deepEqual(added[0].flow.range, { start: 5, end: 7 });
});

test('tree comments revalidate the target after text entry', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flow-comment-recheck-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'a.js'), 'one\ntwo\nthree\n');
  const f = fixture(t);
  const uri = { fsPath: join(root, 'a.js'), scheme: 'file' };
  f.entries.clear();
  f.entries.set(root, { rootPath: root, head: 'abc', error: false,
    files: new Map([[uri.fsPath, { name: 'a.js', badge: 'M', change: { uri } }]]), store: f.store });
  const added = [];
  const subscriptions = [];
  const disposable = () => ({ dispose() {} });
  let visibility;
  let provider;
  const tree = { onDidChangeVisibility(fn) { visibility = fn; return disposable(); }, dispose() {} };
  f.vscode.window.createTreeView = (id, options) => { provider = options.treeDataProvider; return tree; };
  const inputs = [];
  f.vscode.window.showInputBox = async options => {
    inputs.push(options?.value);
    return inputs.length === 1 ? 'Text entered before an edit' : undefined;
  };
  f.vscode.window.showWarningMessage = message => { f.warning = message; };
  f.vscode.workspace = { openTextDocument: async () => ({ lineCount: 3 }) };
  f.vscode.Range = class { constructor(startLine, startCharacter, endLine, endCharacter) {
    this.start = { line: startLine, character: startCharacter }; this.end = { line: endLine, character: endCharacter };
  } };
  let resolutions = 0;
  f.vscode.commands.executeCommand = async command => {
    if (command !== 'vscode.executeDocumentSymbolProvider') return;
    resolutions++;
    if (resolutions === 1) return [{ name: 'call', range: { start: { line: 0 }, end: { line: 0 } }, children: [] }];
    return [{ name: 'missing', range: { start: { line: 0 }, end: { line: 0 } }, children: [] }];
  };
  const snapshots = { entries: f.entries, subscribe(fn) { f.listeners.add(fn); fn(f.entries); return () => f.listeners.delete(fn); } };
  registerFlowView({ subscriptions }, f.vscode, {}, snapshots, { addFlow: async value => added.push(value) });
  t.after(() => subscriptions.forEach(item => item?.dispose?.()));
  visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  await f.commands.get('reviewFlow.comment')(provider.getChildren()[0].children[0]);
  assert.equal(resolutions, 2);
  assert.deepEqual(inputs, [undefined, 'Text entered before an edit']);
  assert.equal(added.length, 0);
  assert.equal(f.warning, undefined);
});

test('validation failures mark the call row and successful retries clear the warning', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flow-warning-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'a.js'), 'one\n');
  const f = fixture(t);
  const uri = { fsPath: join(root, 'a.js'), scheme: 'file' };
  f.entries.clear();
  f.entries.set(root, { rootPath: root, head: 'abc', error: false,
    files: new Map([[uri.fsPath, { name: 'a.js', badge: 'M', change: { uri } }]]), store: f.store });
  let inputCount = 0;
  f.vscode.window.showInputBox = async options => {
    inputCount++;
    return inputCount === 1 ? 'Preserved text' : undefined;
  };
  f.vscode.window.showWarningMessage = message => { f.warning = message; };
  f.vscode.workspace = { openTextDocument: async () => ({ lineCount: 1 }) };
  f.vscode.Range = class {
    constructor(startLine, startCharacter, endLine, endCharacter) {
      this.start = { line: startLine, character: startCharacter };
      this.end = { line: endLine, character: endCharacter };
    }
  };
  f.vscode.commands.executeCommand = async command => {
    if (command === 'vscode.executeDocumentSymbolProvider') return [{ name: 'other', range: { start: { line: 0 }, end: { line: 0 } }, children: [] }];
  };
  const subscriptions = [];
  const disposable = () => ({ dispose() {} });
  let visibility;
  let provider;
  const tree = { onDidChangeVisibility(fn) { visibility = fn; return disposable(); }, dispose() {} };
  f.vscode.window.createTreeView = (id, options) => { provider = options.treeDataProvider; return tree; };
  const snapshots = {
    entries: f.entries,
    subscribe(fn) { f.listeners.add(fn); fn(f.entries); return () => f.listeners.delete(fn); }
  };
  registerFlowView({ subscriptions }, f.vscode, {}, snapshots, { addFlow: async () => {} });
  t.after(() => subscriptions.forEach(item => item?.dispose?.()));
  visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  const row = provider.getChildren()[0].children[0];
  await f.commands.get('reviewFlow.comment')(row);
  assert.match(row.validationError, /no longer exists: call/);
  const warned = provider.getTreeItem(row);
  assert.equal(warned.iconPath.id, 'warning');
  assert.match(warned.description, /Invalid/);
  assert.match(warned.tooltip, /no longer exists: call/);
  f.vscode.commands.executeCommand = async () => {};
  f.vscode.workspace.openTextDocument = async () => ({ lineCount: 1 });
  await f.commands.get('reviewFlow.comment')(row);
  assert.equal(row.validationError, undefined);
});

test('invalid tree comments do not request text or create a thread', async t => {
  const f = fixture(t);
  let inputRequested = false;
  let addCalled = false;
  f.vscode.window.showInputBox = async () => { inputRequested = true; return 'Lost comment'; };
  f.vscode.window.showWarningMessage = message => { f.warning = message; };
  f.vscode.commands.executeCommand = async command => {
    if (command === 'vscode.executeDocumentSymbolProvider') throw Error('Symbol provider failed');
  };
  f.vscode.workspace = { openTextDocument: async () => ({ lineCount: 1 }) };
  const subscriptions = [];
  const disposable = () => ({ dispose() {} });
  let visibility;
  let provider;
  const tree = { onDidChangeVisibility(fn) { visibility = fn; return disposable(); }, dispose() {} };
  f.vscode.window.createTreeView = (id, options) => { provider = options.treeDataProvider; return tree; };
  const snapshots = {
    entries: f.entries,
    subscribe(fn) { f.listeners.add(fn); fn(f.entries); return () => f.listeners.delete(fn); }
  };
  registerFlowView({ subscriptions }, f.vscode, {}, snapshots, { addFlow: async () => { addCalled = true; } });
  t.after(() => subscriptions.forEach(item => item?.dispose?.()));
  visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  const row = provider.getChildren()[0].children[0];
  await f.commands.get('reviewFlow.comment')(row);
  assert.equal(inputRequested, false);
  assert.equal(addCalled, false);
  assert.match(f.warning, /realpath|Symbol provider failed/);
});

test('file edits mark an existing flow stale without a HEAD change', async t => {
  const f = fixture(t);
  const entry = f.entries.get('/repo');
  entry.fingerprints = new Map([['/repo/a.js', 'first']]);
  f.visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), false);
  const nextStore = {
    loadFlow: f.store.loadFlow,
    onFlowChange(fn) {
      this.notify = fn;
      return { ready: this.loadFlow().then(fn), close() {} };
    }
  };
  f.entries.set('/repo', { ...entry, store: nextStore, fingerprints: new Map([['/repo/a.js', 'second']]) });
  for (const refresh of f.listeners) refresh(f.entries);
  await new Promise(setImmediate);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), true);
  assert.equal(f.view.provider.getTreeItem(f.view.provider.getChildren()[0]).description, 'Stale');
});

test('a newly published report starts fresh before later edits', async t => {
  const f = fixture(t);
  const entry = f.entries.get('/repo');
  entry.fingerprints = new Map([['/repo/a.js', 'first']]);
  f.visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  entry.fingerprints = new Map([['/repo/a.js', 'second']]);
  f.store.notify({ ...await f.store.loadFlow(), flows: [{ title: 'New report', nodes: [] }] });
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), false);
  const nextStore = {
    loadFlow: async () => ({ base: 'abc', flows: [{ title: 'New report', nodes: [] }] }),
    onFlowChange(fn) { this.notify = fn; return { ready: this.loadFlow().then(fn), close() {} }; }
  };
  f.entries.set('/repo', { ...entry, store: nextStore, fingerprints: new Map([['/repo/a.js', 'third']]) });
  for (const refresh of f.listeners) refresh(f.entries);
  await new Promise(setImmediate);
  assert.equal(f.contexts.get('reviewFlow.hasStaleReport'), true);
});

test('flow view subscribes only while visible and renders published flows', async t => {
  const f = fixture(t);
  assert.equal(f.scans(), 0);
  f.visibility({ visible: true });
  await new Promise(setImmediate);
  await new Promise(setImmediate);
  assert.equal(f.scans(), 1);
  const roots = f.view.provider.getChildren();
  assert.equal(roots.length, 1);
  assert.equal(roots[0].title, 'Flow');
  const row = roots[0].children[0];
  const call = f.view.provider.getTreeItem(row);
  assert.equal(call.label, '~ call()');
  assert.equal(call.description, 'a.js');
  assert.match(call.tooltip, /a\.js:call\(\)/);
  assert.equal(call.resourceUri.fsPath, '/repo/a.js');
  assert.equal(call.iconPath.id, 'file');
  assert.equal(call.command.command, 'reviewFlow.open');
  assert.equal(call.command.arguments[0], row);
  assert.equal(roots[0].children.some(item => item.contextValue === 'unmapped'), false);
  assert.equal(f.view.provider.getChildren(row).length, 0);
  for (const refresh of f.listeners) refresh(f.entries);
  assert.equal(f.view.provider.getChildren()[0], roots[0]);
  f.entries.get('/repo').head = 'different';
  for (const refresh of f.listeners) refresh(f.entries);
  const stale = f.view.provider.getChildren()[0];
  assert.equal(f.view.provider.getTreeItem(stale).iconPath.id, 'warning');
  assert.equal(f.view.provider.getTreeItem(stale.children[0]).command, undefined);
  f.store.notify({ ...await f.store.loadFlow(), flows: [{ title: 'Second', nodes: [] }] });
  assert.equal(f.view.provider.getChildren()[0].title, 'Second');
  let warning;
  f.vscode.window.showWarningMessage = message => { warning = message; };
  await f.commands.get('reviewFlow.open')(row);
  assert.match(warning, /review changed/);
  f.visibility({ visible: false });
  assert.equal(f.scans(), 0);
  assert.equal(f.store.closed, true);
  assert.equal(f.listeners.size, 0);
  f.visibility({ visible: true });
  await new Promise(setImmediate);
  assert.equal(f.scans(), 1);
});
