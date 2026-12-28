const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { mkdtemp, mkdir, rm } = require('node:fs/promises');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { pickTarget, tipUri, registerTargets } = require('../src/targets.ts');
const { createSnapshots, collect } = require('../src/snapshots.ts');
const { review } = require('../src/review.ts');
const { storeFor } = require('../src/store.ts');
const { dispatch } = require('../reviewServer');
const { buildFlowTree } = require('../src/reviewFlow.ts');
const { openReview, resolveFlowTarget } = require('../src/multiDiff.ts');

const base = '1'.repeat(40);
const tip = '2'.repeat(40);
const ancestor = '3'.repeat(40);
const target = { base, tip, kind: 'commits', label: 'main → topic' };
const root = '/repo';
const file = fsPath => ({ fsPath, scheme: 'file' });
const git = {
  toGitUri(uri, ref) {
    return { ...uri, scheme: 'git', ref, with(update) { return { ...this, ...update }; } };
  }
};

test('branch mode pins the merge base; direct mode keeps the exact commit', async () => {
  const repo = {
    rootUri: file(root), state: { HEAD: { commit: base } },
    getRefs: async () => [{ name: 'main', commit: base, type: 0 }, { name: 'origin/topic', commit: tip, type: 1 }],
    getMergeBase: async (a, b) => { assert.deepEqual([a, b], [base, tip]); return ancestor; },
    getCommit: async sha => { assert.equal(sha, tip.slice(0, 8)); return { hash: tip }; }
  };
  const pick = (...labels) => pickTarget({ window: {
    showQuickPick(items) { const label = labels.shift(); return items.find(item => item.label === label); },
    showInputBox: () => tip.slice(0, 8)
  } }, repo);
  assert.deepEqual(await pick('Compare Branches', 'main', 'origin/topic'),
    { base: ancestor, tip, kind: 'branch', label: 'main … origin/topic' });
  assert.equal((await pick('Compare Commits', 'HEAD', 'Enter commit ID…')).base, base);
  assert.equal(await pick('Working Tree'), null);
  assert.equal(await pick('Compare Branches', 'main'), undefined);
  repo.getMergeBase = async () => undefined;
  await assert.rejects(pick('Compare Branches', 'main', 'origin/topic'), /common ancestor/);
});

test('target selection handles repository choices, cancellation, and refresh failures', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-targets-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const one = join(dir, 'one');
  const two = join(dir, 'two');
  await mkdir(one);
  await mkdir(two);
  const repos = [one, two].map(path => ({ rootUri: file(path) }));
  const listeners = {};
  const commands = {};
  const flags = {};
  const errors = [];
  let picks = [];
  const vscode = {
    EventEmitter: class {
      constructor() { this.event = fn => { listeners.change = fn; return { dispose() {} }; }; }
      fire(repo) { listeners.change?.(repo); }
      dispose() {}
    },
    commands: { executeCommand(_, key, value) { flags[key] = value; }, registerCommand(name, fn) { commands[name] = fn; return { dispose() {} }; } },
    window: {
      showErrorMessage: message => errors.push(message),
      showQuickPick: async items => picks.shift()(items)
    }
  };
  const git = {
    repositories: repos,
    onDidOpenRepository(fn) { listeners.open = fn; return { dispose() {} }; },
    onDidCloseRepository(fn) { listeners.close = fn; return { dispose() {} }; }
  };
  const subscriptions = [];
  const targets = registerTargets({ subscriptions }, vscode, git);
  t.after(() => subscriptions.forEach(item => item.dispose?.()));
  await targets.get(one);
  assert.equal(targets.current(one).target, null);
  assert.equal(targets.current('missing'), undefined);
  await assert.rejects(targets.get('missing'), /Open the Git checkout/);
  picks = [items => items[0], items => items[0]];
  await commands['reviewFlow.selectTarget']();
  assert.equal(errors.length, 0);

  picks = [items => items[0], items => items[0]];
  await commands['reviewFlow.selectTarget'](one);
  assert.equal(targets.current(one).target, null);
  picks = [() => undefined];
  await commands['reviewFlow.selectTarget']();
  assert.equal(targets.current(one).target, null);
  listeners.close(repos[0]);
  assert.equal(targets.current(one), undefined);
  await assert.rejects(targets.get(one), /Open the Git checkout/);
  const checkout = await storeFor(one);
  await checkout.select({ ...target, kind: 'github' }, { head: tip, title: 'PR' });
  listeners.open(repos[0]);
  listeners.open(repos[0]);
  await targets.get(one);
  assert.equal(flags['reviewFlow.hasPull'], true);
  assert.equal(flags['reviewFlow.hasComparison'], true);
  assert.equal(flags['reviewFlow.hasLocal'], true);
  listeners.close(repos[1]);
  assert.equal(flags['reviewFlow.hasLocal'], false);
  await commands['reviewFlow.backToWorkingTree']();
  assert.equal((await targets.get(one)).target, null);
  assert.equal(flags['reviewFlow.hasComparison'], false);
  assert.equal(flags['reviewFlow.hasPull'], false);
  assert.equal(flags['reviewFlow.hasLocal'], true);
  assert.equal(errors.length, 0);
  git.repositories = [];
  await commands['reviewFlow.selectTarget']();
  assert.match(errors.at(-1), /Open a Git checkout/);
});

test('one pinned comparison excludes local edits and opens both sides from Git', async () => {
  const repo = {
    rootUri: file(root),
    get state() { throw Error('Read local state during pinned comparison'); },
    async diffBetweenWithStats2(range) {
      assert.equal(range, base + '..' + tip);
      return [
        { status: 1, uri: file('/repo/added.js'), insertions: 7, deletions: 0 },
        { status: 6, uri: file('/repo/gone.js'), insertions: 0, deletions: 8 },
        { status: 3, uri: file('/repo/new.js'), originalUri: file('/repo/old.js'), insertions: 2, deletions: 1 }
      ];
    }
  };
  const tree = await review(repo, new AbortController().signal, target);
  assert.deepEqual([tree.added, tree.removed], [9, 9]);
  const files = new Map();
  collect(tree, files);
  const vscode = { Uri: { file, parse: id => id }, commands: { executeCommand: (_, value) => value } };
  const multi = await openReview([{ tree: { id: root }, files }], { root, id: '/repo/new.js' }, git, vscode);
  const [added, deleted, renamed] = multi.resources;
  assert.equal(added.originalUri, undefined);
  assert.equal(added.modifiedUri.ref, tip);
  assert.equal(deleted.originalUri.ref, base);
  assert.equal(deleted.modifiedUri, undefined);
  assert.equal(renamed.originalUri.fsPath, '/repo/old.js');
  assert.equal(renamed.originalUri.ref, base);
  assert.equal(renamed.modifiedUri.ref, tip);
  assert.equal(multi.reveal.modifiedUri.ref, tip);
  assert.notEqual(renamed.modifiedUri.fragment, tipUri(git, file('/repo/new.js'), { ...target, base: ancestor }).fragment);

  const snapshot = { rootPath: root, head: base, target, files };
  const node = { file: 'new.js', symbol: 'new.js:run()', line: 1, change: 'modified', base, tip };
  vscode.workspace = { openTextDocument: async () => ({ lineCount: 2 }) };
  vscode.commands.executeCommand = async () => [];
  vscode.Range = class {};
  const resolve = values => resolveFlowTarget({ ...node, ...values }, snapshot, git, vscode);
  assert.equal((await resolve({})).uri.ref, tip);
  assert.equal((await resolve({ change: 'removed' })).uri.fsPath, '/repo/old.js');
  assert.equal((await resolve({ change: 'context', file: 'untouched.js' })).uri.ref, tip);
  await assert.rejects(resolve({ tip: ancestor }), /stale/);
  await assert.rejects(resolve({ file: 'gone.js' }), /matching change/);
  assert.equal(buildFlowTree({ base, tip: ancestor, flows: [] }, snapshot).stale, true);
});

test('a running agent follows the selection without leaking comments or overwriting another flow', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'target-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const checkout = join(dir, 'repo');
  await mkdir(checkout);
  const open = () => storeFor(checkout, join(dir, 'data'));
  const writer = await open();
  const agent = await open();
  const call = async (name, args = {}) => {
    const { result } = await dispatch(agent, { id: 1, method: 'tools/call', params: { name, arguments: args } });
    return result.isError ? null : JSON.parse(result.content[0].text);
  };
  const working = { id: randomUUID(), file: 'a.js', messages: ['Working'] };
  const committed = { id: randomUUID(), file: 'a.js', messages: ['Committed'], target };
  await writer.save(working);
  await writer.saveFlow({ base, flows: [] });
  await writer.select(target);
  assert.deepEqual(await call('review_target'), target);
  const pinned = await writer.active();
  await pinned.save(committed);
  assert.deepEqual(await call('review_list'), [committed]);
  assert.equal(await call('review_resolve', { id: working.id }), null);
  const report = { base, tip, flows: [{ title: 'Pinned', nodes: [] }] };
  assert.ok(await call('review_publish_flow', report));
  assert.equal(await call('review_publish_flow', { base, flows: [] }), null);
  assert.deepEqual(await pinned.loadFlow(), report);
  await writer.select({ ...target, base: ancestor });
  assert.deepEqual(await call('review_list'), []);
  assert.equal(await call('review_publish_flow', report), null);
  assert.equal(await (await writer.active()).loadFlow(), null);
  await writer.select(null);
  assert.deepEqual(await call('review_list'), [working]);
  assert.equal(await call('review_publish_flow', report), null);
  assert.deepEqual(await writer.loadFlow(), { base, flows: [] });
  await writer.select(target);
  const reopened = await (await open()).active();
  assert.deepEqual(await reopened.loadFlow(), report);
  assert.deepEqual(await call('review_show', { id: committed.id }), committed);
  await assert.rejects(writer.select({ ...target, tip: '../other' }), /Invalid/);
});

test('switching targets discards delayed work and stops local status refreshes', async t => {
  let change, listening = false, store = { target: null };
  const targets = {
    get: async () => store,
    onChange(fn) { change = fn; return { dispose() {} }; }
  };
  const repo = { rootUri: file(root), state: {
    HEAD: { commit: ancestor },
    onDidChange() { listening = true; return { dispose() { listening = false; } }; }
  } };
  const first = Promise.withResolvers();
  let calls = 0;
  const snapshots = createSnapshots({
    repositories: [repo], onDidOpenRepository: () => ({ dispose() {} }), onDidCloseRepository: () => ({ dispose() {} })
  }, async (_, signal, selected) => {
    calls++;
    if (!selected) return first.promise;
    return { name: 'comparison', children: new Map() };
  }, targets);
  t.after(() => snapshots.dispose());
  const stop = snapshots.subscribe(() => {});
  await new Promise(setImmediate);
  assert.equal(listening, true);
  store = { target };
  change(repo);
  await new Promise(setImmediate);
  assert.equal(listening, false);
  first.resolve({ name: 'stale', children: new Map() });
  await new Promise(setImmediate);
  assert.equal(snapshots.entries.get(root).root.name, 'comparison');
  assert.equal(snapshots.entries.get(root).head, base);
  stop();
  change(repo);
  await new Promise(setImmediate);
  assert.equal(calls, 2);
});
