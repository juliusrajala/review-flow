const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdir, mkdtemp, readFile, rm, writeFile, symlink } = require('node:fs/promises');
const { randomUUID } = require('node:crypto');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { validateReport, buildFlowTree, flowContext } = require('../src/reviewFlow.ts');
const { openFlowNode, resolveFlowTarget } = require('../src/multiDiff.ts');
const { storeFor } = require('../src/store.ts');

const report = () => ({ base: null, flows: [{ title: 'Resolve', nodes: [{
  symbol: 'reviewServer.js:call()', file: 'reviewServer.js', line: 31, change: 'modified',
  children: [{ symbol: 'store.js:resolve()', file: 'store.js', line: 78, endLine: 84, change: 'added' }]
}] }] });

test('validate complete reports and reject unsafe or unknown data', () => {
  const normalized = validateReport(report());
  assert.equal(normalized.flows[0].nodes[0].endLine, 31);
  assert.equal(normalized.flows[0].nodes[0].children[0].endLine, 84);
  for (const file of ['/etc/passwd', '../other', 'a/../../b', 'C:/other', 'file:a', 'a//b', 'a/./b']) {
    const input = report();
    input.flows[0].nodes[0].file = file;
    assert.throws(() => validateReport(input), /path/i, file);
  }
  for (const change of ['line', 0, 1.5, 10]) {
    const input = report();
    if (change === 10) input.flows[0].nodes[0].endLine = 9;
    else input.flows[0].nodes[0].line = change;
    assert.throws(() => validateReport(input), /range/i);
  }
  const unknown = report();
  unknown.flows[0].nodes[0].command = 'git';
  assert.throws(() => validateReport(unknown), /fields/);
  const deep = report();
  deep.flows[0].nodes = [];
  let parent = deep.flows[0];
  for (let i = 0; i < 18; i++) {
    const child = { symbol: 'a.js:call()', file: 'a.js', line: 1, change: 'context', children: [] };
    if (parent.nodes) parent.nodes = [child];
    else parent.children = [child];
    parent = child;
  }
  assert.throws(() => validateReport(deep), /large/);
});

test('tree keeps repeated calls distinct and preserves file function labels', () => {
  const input = report();
  input.base = 'abc';
  input.flows[0].nodes.push(input.flows[0].nodes[0]);
  const file = file => ({ change: { uri: { fsPath: '/repo/' + file } }, badge: 'M' });
  const snapshot = { rootPath: '/repo', head: 'abc', files: new Map([
    ['/repo/reviewServer.js', file('reviewServer.js')], ['/repo/store.js', file('store.js')],
    ['/repo/other.js', file('other.js')]
  ]) };
  const tree = buildFlowTree(input, snapshot);
  assert.equal(tree.stale, false);
  assert.equal(tree.flows[0].children[0].id === tree.flows[0].children[1].id, false);
  assert.equal(tree.flows[0].children[0].symbol, 'reviewServer.js:call()');
  assert.equal(tree.flows[0].children[0].children[0].symbol, 'store.js:resolve()');
  assert.throws(() => validateReport({ base: null, flows: [{ title: 'Bad', nodes: [{ symbol: 'call', file: 'a.js', line: 1, change: 'added' }] }] }), /file\.js:function/);
  assert.throws(() => validateReport({ base: null, flows: [{ title: 'Bad', nodes: [{ symbol: 'b.js:call()', file: 'a.js', line: 1, change: 'added' }] }] }), /same file/);
  assert.equal('unmapped' in tree, false);
  assert.equal(buildFlowTree(input, { ...snapshot, head: 'def' }).stale, true);
  const child = tree.flows[0].children[0].children[0];
  assert.deepEqual(flowContext(child), {
    title: 'Resolve', callPath: 'reviewServer.js:call() → store.js:resolve()', symbol: 'store.js:resolve()',
    file: 'store.js', range: { start: 78, end: 84 }, side: 'working'
  });
});

test('navigation rejects escapes and stale ranges and reveals a safe range', async t => {
  const root = await mkdtemp(join(tmpdir(), 'flow-open-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await writeFile(join(root, 'a.js'), 'one\ntwo\nthree\nfour\nfive\n');
  const outside = await mkdtemp(join(tmpdir(), 'flow-outside-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, 'outside.js'), 'one\ntwo\nthree\n');
  await symlink(join(outside, 'outside.js'), join(root, 'link.js'));
  const calls = [];
  const vscode = {
    Uri: { file: path => ({ fsPath: path, scheme: 'file' }), parse: value => value },
    Range: class {
      constructor(start, col, end, endCol) {
        if (typeof start === 'object') {
          this.start = start.start;
          this.end = start.end;
        } else {
          this.start = { line: start, character: col };
          this.end = { line: end, character: endCol };
        }
      }
    },
    workspace: { openTextDocument: async uri => ({
      uri, lineCount: (await readFile(uri.fsPath, 'utf8')).split('\n').length - 1
    }) },
    commands: { executeCommand: async (...args) => { calls.push(args); } },
    window: {}
  };
  const uri = { fsPath: join(root, 'a.js'), toString: () => 'file:///a.js' };
  const unrelated = { document: { uri: 'file:///other.js' }, selection: 'untouched' };
  vscode.window.activeTextEditor = unrelated;
  const snapshot = { rootPath: root, head: 'abc', files: new Map([[uri.fsPath, {
    name: 'a.js', badge: 'M', head: 'abc', change: { uri }
  }]]) };
  const git = { toGitUri: (value, head) => ({ fsPath: value.fsPath, scheme: 'git', head }) };
  const node = { symbol: 'a.js:run()', file: 'a.js', line: 2, endLine: 3, change: 'modified', stale: false };
  await openFlowNode(node, snapshot, git, vscode);
  assert.equal(unrelated.selection, 'untouched');
  await openFlowNode(node, snapshot, git, vscode, () => false);
  const multi = calls.find(call => call[0] === '_workbench.openMultiDiffEditor');
  assert.deepEqual(multi[1].reveal.range, { startLineNumber: 2, startColumn: 1, endLineNumber: 3, endColumn: 1 });
  await assert.rejects(openFlowNode({ ...node, endLine: 9 }, snapshot, git, vscode), /stale/);
  await assert.rejects(openFlowNode({ ...node, file: 'link.js' }, snapshot, git, vscode), /symlink|outside/);
  await assert.rejects(openFlowNode({ ...node, stale: true }, snapshot, git, vscode), /stale/);
  assert.equal(calls.filter(call => call[0] === '_workbench.openMultiDiffEditor').length, 1);
  vscode.commands.executeCommand = async (command, ...args) => {
    if (command === 'vscode.executeDocumentSymbolProvider') return [{
      name: 'run',
      range: { start: { line: 0 }, end: { line: 3 } },
      selectionRange: { start: { line: 0 }, end: { line: 0 } },
      children: []
    }];
    calls.push([command, ...args]);
  };
  await openFlowNode(node, snapshot, git, vscode);
  const resolved = calls.filter(call => call[0] === '_workbench.openMultiDiffEditor').at(-1);
  assert.equal(resolved[1].reveal.range.startLineNumber, 1);
  assert.equal(resolved[1].reveal.range.endLineNumber, 4);
  assert.equal(resolved[1].multiDiffSourceUri, multi[1].multiDiffSourceUri);
  await assert.rejects(openFlowNode({ ...node, symbol: 'a.js:missing()' }, snapshot, git, vscode), /no longer exists/);
  await assert.rejects(openFlowNode({ ...node, line: 5, endLine: 5 }, snapshot, git, vscode), /does not contain/);
  await assert.rejects(openFlowNode({ ...node, line: 9, endLine: 9 }, snapshot, git, vscode), /stale/);
  const alias = join(outside, 'checkout');
  await symlink(root, alias);
  const viaAlias = await resolveFlowTarget({ ...node, change: 'context' }, { ...snapshot, rootPath: alias }, git, vscode);
  assert.equal(viaAlias.uri.fsPath, join(alias, 'a.js'));
  const deleted = join(root, 'gone.js');
  const deletedUri = { fsPath: deleted };
  snapshot.files.set(deleted, { name: 'gone.js', badge: 'D', head: 'abc', change: { uri: deletedUri } });
  vscode.workspace.openTextDocument = async uri => ({ uri, lineCount: 3 });
  await openFlowNode({ symbol: 'gone.js:run()', file: 'gone.js', line: 2, endLine: 2, change: 'removed', base: 'abc', stale: false }, snapshot, git, vscode);
  const removed = calls.at(-1);
  assert.equal(removed[0], 'vscode.open');
  assert.equal(removed[1].scheme, 'git');
  assert.equal(removed[1].head, 'abc');
  assert.equal(removed[2].selection.start.line, 0);
});

test('clear flow removes only the active report and notifies watchers', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'clear-flow-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'repo');
  await mkdir(checkout);
  const store = await storeFor(checkout, join(dir, 'private'));
  const target = { kind: 'commits', base: '1'.repeat(40), tip: '2'.repeat(40), label: 'main → topic' };
  await store.saveFlow(report());
  const comment = { id: randomUUID(), file: 'reviewServer.js', messages: ['Keep this'] };
  await store.save(comment);
  await store.select(target);
  const pinned = await store.active();
  await pinned.saveFlow({ ...report(), base: target.base, tip: target.tip });
  const updates = [];
  const watcher = pinned.onFlowChange(value => updates.push(value), error => { throw error; });
  t.after(() => watcher.close());
  await watcher.ready;
  assert.equal(await pinned.clearFlow(), true);
  assert.equal(await pinned.clearFlow(), false);
  assert.equal(await pinned.loadFlow(), null);
  assert.equal((await store.loadFlow()).flows[0].title, 'Resolve');
  assert.deepEqual((await store.list()).map(record => record.id), [comment.id]);
  assert.deepEqual(await pinned.list(), []);
  for (let i = 0; i < 20 && updates.at(-1) !== null; i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.at(-1), null);
});

test('atomic flow storage isolates checkouts and retains the prior report on failure', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'flow-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(join(dir, 'one'));
  await mkdir(join(dir, 'two'));
  const first = await storeFor(join(dir, 'one'), join(dir, 'private'));
  const second = await storeFor(join(dir, 'two'), join(dir, 'private'));
  await first.saveFlow(report());
  const next = report();
  next.flows[0].title = 'Updated';
  await first.saveFlow(next);
  assert.equal((await first.loadFlow()).flows[0].title, 'Updated');
  assert.equal(await second.loadFlow(), null);
  await assert.rejects(first.saveFlow({ base: null, flows: [{ title: 'Bad', nodes: [{ file: '../bad' }] }] }));
  assert.equal((await first.loadFlow()).flows[0].title, 'Updated');
  assert.deepEqual(await first.list(), []);
  const thirdPath = join(dir, 'three');
  await mkdir(thirdPath);
  const third = await storeFor(thirdPath, join(dir, 'private'));
  const updates = [];
  const watcher = third.onFlowChange(value => updates.push(value), error => { throw error; });
  t.after(() => watcher.close());
  await watcher.ready;
  await third.saveFlow(report());
  for (let i = 0; i < 20 && !updates.at(-1); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(updates.at(-1)?.flows[0].title, 'Resolve');
  const freshPath = join(dir, 'fresh');
  await mkdir(freshPath);
  const fresh = await storeFor(freshPath, join(dir, 'missing', 'private'));
  const freshUpdates = [];
  const freshWatcher = fresh.onFlowChange(value => freshUpdates.push(value), error => { throw error; });
  t.after(() => freshWatcher.close());
  await freshWatcher.ready;
  await fresh.saveFlow(report());
  for (let i = 0; i < 20 && !freshUpdates.at(-1); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(freshUpdates.at(-1)?.flows[0].title, 'Resolve');
  const repeated = Array.from({ length: 4 }, (_, index) => {
    const value = report();
    value.flows[0].title = 'Publication ' + index;
    return first.saveFlow(value);
  });
  await Promise.all(repeated);
  assert.match((await first.loadFlow()).flows[0].title, /^Publication [0-3]$/);
  assert.equal(JSON.parse(await readFile(join(dir, 'private', require('node:crypto').createHash('sha256')
    .update(require('node:fs').realpathSync(join(dir, 'one'))).digest('hex'), 'flow.snapshot'))).flows[0].title,
    (await first.loadFlow()).flows[0].title);
});
