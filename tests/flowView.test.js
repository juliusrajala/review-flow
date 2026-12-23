const { test } = require('node:test');
const assert = require('node:assert/strict');
const { registerFlowView } = require('../src/flowView');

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
  const vscode = {
    EventEmitter: class { constructor() { this.event = () => disposable(); } fire() {} dispose() {} },
    TreeItem: class { constructor(label, collapsible) { this.label = label; this.collapsibleState = collapsible; } },
    TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
    ThemeIcon: class { static File = { id: 'file' }; constructor(id) { this.id = id; } },
    Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    window: {
      createTreeView: () => tree,
      showErrorMessage: error => { throw Error(error); },
      showWarningMessage() {}, showInputBox: async () => undefined
    },
    commands: { registerCommand(name, fn) { commands.set(name, fn); return disposable(); }, executeCommand: async () => {} }
  };
  const report = { base: 'abc', flows: [{ title: 'Flow', nodes: [{
    symbol: 'a.js:call()', file: 'a.js', line: 1, endLine: 1, change: 'modified', children: []
  }] }] };
  const store = {
    loadFlow: async () => report,
    onFlowChange(fn) {
      this.notify = fn;
      return { ready: this.loadFlow().then(fn), close: () => { this.closed = true; } };
    }
  };
  const subscriptions = [];
  entries.get('/repo').store = store;
  const view = registerFlowView({ subscriptions }, vscode, {}, snapshots, null);
  t.after(() => subscriptions.forEach(value => value.dispose?.()));
  return { view, vscode, tree, entries, store, commands, listeners,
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
