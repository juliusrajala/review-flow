const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile, symlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { review } = require('../src/review.ts');

test('icon lookup prefers exact names, compound extensions and named folders', () => {
  const { iconKeys } = require('../src/icons.ts');
  const theme = {
    file: 'file', fileNames: { 'package.json': 'package' },
    fileExtensions: { json: 'json', 'test.js': 'test', js: 'js' },
    folderNames: { src: 'src' }, folderNamesExpanded: { src: 'src-open' }
  };
  assert.deepEqual(iconKeys(theme, 'package.json'), ['package']);
  assert.deepEqual(iconKeys(theme, 'a.test.js'), ['test']);
  assert.deepEqual(iconKeys(theme, 'unknown'), ['file']);
  assert.deepEqual(iconKeys(theme, 'src', true), ['src', 'src-open']);
});

async function waitFor(condition, message) {
  for (let attempt = 0; attempt < 20; attempt++) {
    if (condition()) return;
    await new Promise(setImmediate);
  }
  assert.fail(message);
}

function repository(path = '/repo') {
  return {
    rootUri: { fsPath: path, scheme: 'file' },
    state: { HEAD: { commit: 'abc' }, untrackedChanges: [], workingTreeChanges: [] },
    diffBetweenWithStats2: async () => []
  };
}

test('one comparison covers all tracked files and nested totals', async () => {
  const repo = repository();
  let calls = 0;
  repo.diffBetweenWithStats2 = async head => {
    calls++;
    assert.equal(head, 'abc');
    return [
      { uri: { fsPath: '/repo/src/lib/a' }, status: 5, insertions: 8, deletions: 3 },
      { uri: { fsPath: '/repo/src/b' }, status: 6, insertions: 0, deletions: 4 }
    ];
  };
  const root = await review(repo, new AbortController().signal);
  assert.equal(calls, 1);
  const src = root.children.get('src/');
  assert.equal(src.children.get('lib/').removed, 3);
  assert.equal(src.children.get('b').badge, 'D');
  const files = new Map();
  require('../src/snapshots.ts').collect(root, files);
  const tree = require('../src/extension.ts').serialize(root, '/repo');
  const [lib, b] = tree.children[0].children;
  assert.equal(lib.children[0].id, '/repo/src/lib/a');
  assert.equal(b.badge, 'D');
  assert.equal(files.get(b.id).head, 'abc');
  assert.ok(!('change' in b));
  assert.deepEqual([root.added, root.removed], [8, 7]);
});

test('tracked scans stop before reading files after cancellation', async () => {
  const repo = repository();
  const controller = new AbortController();
  repo.diffBetweenWithStats2 = async () => {
    controller.abort();
    return [{ uri: { fsPath: '/repo/a.ts' }, status: 5, insertions: 1, deletions: 0 }];
  };
  await assert.rejects(review(repo, controller.signal), /aborted/);
});

test('working tree fingerprints change when file content changes', async t => {
  const path = await mkdtemp(join(tmpdir(), 'review-fingerprint-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const file = join(path, 'a.js');
  await writeFile(file, 'one\n');
  const repo = repository(path);
  repo.diffBetweenWithStats2 = async () => [{ uri: { fsPath: file }, status: 5, insertions: 1, deletions: 0 }];
  const first = await review(repo, new AbortController().signal);
  const firstHash = first.children.get('a.js').fingerprint;
  assert.match(firstHash, /^[a-f0-9]{64}$/);
  await writeFile(file, 'one\ntwo\n');
  const second = await review(repo, new AbortController().signal);
  assert.notEqual(second.children.get('a.js').fingerprint, firstHash);
});

test('count new text once; skip links, binaries, missing and large files', async t => {
  const path = await mkdtemp(join(tmpdir(), 'review-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  await writeFile(join(path, 'text'), 'one\ntwo');
  await writeFile(join(path, 'binary'), Buffer.alloc(1));
  await writeFile(join(path, 'large'), 'x'.repeat(262145));
  await symlink('text', join(path, 'link'));
  const repo = repository(path);
  repo.state.untrackedChanges = ['text', 'text', 'binary', 'missing', 'link', 'large'].map(name =>
    ({ uri: { fsPath: join(path, name) }, status: 7 }));
  const root = await review(repo, new AbortController().signal);
  assert.deepEqual([root.added, root.skipped], [2, 4]);
});

test('both views share one comparison and release it after the last unsubscribe', async t => {
  const repo = repository();
  let active = 0, comparisons = 0, status;
  repo.state.onDidChange = fn => {
    status = fn;
    active++;
    return { dispose() { active--; } };
  };
  repo.diffBetweenWithStats2 = async () => { comparisons++; return []; };
  const disposable = { dispose() {} };
  const snapshots = require('../src/snapshots.ts').createSnapshots({
    repositories: [repo], onDidOpenRepository: () => disposable, onDidCloseRepository: () => disposable
  });
  t.after(() => snapshots.dispose());
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const updates = [[], []];
  const [changes, flow] = updates.map(list => snapshots.subscribe(entries => list.push(entries.get('/repo').files)));
  await new Promise(setImmediate);
  assert.equal(active, 1);
  assert.equal(comparisons, 1);
  assert.ok(updates[0].at(-1) instanceof Map);
  assert.equal(updates[0].at(-1), updates[1].at(-1));
  changes();
  status();
  t.mock.timers.tick(300);
  await new Promise(setImmediate);
  assert.equal(comparisons, 2);
  assert.equal(updates[1].length, updates[0].length + 1);
  flow();
  assert.equal(active, 0);
  assert.equal(snapshots.entries.size, 0);
});

test('manual refresh updates Git status and keeps a click during a scan', async t => {
  const repo = repository();
  let statusCalls = 0;
  repo.status = async () => { statusCalls++; };
  repo.state.onDidChange = () => ({ dispose() {} });
  const first = Promise.withResolvers();
  const roots = [
    { name: 'first', children: new Map() },
    { name: 'second', children: new Map() },
    { name: 'third', children: new Map() }
  ];
  let calls = 0;
  const snapshots = require('../src/snapshots.ts').createSnapshots({
    repositories: [repo], onDidOpenRepository: () => ({ dispose() {} }), onDidCloseRepository: () => ({ dispose() {} })
  }, async () => {
    calls++;
    if (calls === 1) return first.promise;
    return roots[calls - 2];
  });
  t.after(() => snapshots.dispose());
  const stop = snapshots.subscribe(() => {});
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  const manual = snapshots.refresh();
  assert.equal(calls, 1);
  first.resolve(roots[0]);
  await manual;
  assert.equal(calls, 2);
  assert.equal(statusCalls, 1);
  assert.equal(snapshots.entries.get('/repo').root, roots[0]);
  await snapshots.refresh();
  assert.equal(calls, 3);
  assert.equal(statusCalls, 2);
  assert.equal(snapshots.entries.get('/repo').root, roots[1]);
  stop();
  await snapshots.refresh();
  assert.equal(calls, 3);
});

test('manual refresh retains a Git event raised by the status request', async t => {
  const repo = repository();
  let change;
  repo.state.onDidChange = fn => { change = fn; return { dispose() {} }; };
  repo.status = async () => change();
  let calls = 0;
  const snapshots = require('../src/snapshots.ts').createSnapshots({
    repositories: [repo], onDidOpenRepository: () => ({ dispose() {} }), onDidCloseRepository: () => ({ dispose() {} })
  }, async () => {
    calls++;
    return { name: String(calls), children: new Map() };
  });
  t.after(() => snapshots.dispose());
  const stop = snapshots.subscribe(() => {});
  await new Promise(setImmediate);
  assert.equal(calls, 1);
  await snapshots.refresh();
  assert.equal(calls, 3);
  assert.equal(snapshots.entries.get('/repo').root.name, '3');
  stop();
});

test('refresh changes command awaits snapshots and reports failures', async t => {
  let command, error;
  const disposable = { dispose() {} };
  const vscode = {
    commands: { registerCommand(name, fn) { assert.equal(name, 'reviewFlow.refreshChanges'); command = fn; return disposable; } },
    window: { showErrorMessage(message) { error = message; } }
  };
  let refreshed = false;
  const registration = require('../src/extension.ts').refreshCommand(vscode, {
    refresh: async () => { refreshed = true; }
  });
  assert.equal(registration, disposable);
  await command();
  assert.equal(refreshed, true);
  require('../src/extension.ts').refreshCommand(vscode, { refresh: async () => { throw Error('Unavailable'); } });
  await command();
  assert.equal(error, 'Review Flow: Unavailable');
});

test('collapse command uses the resolved Review Changes view', async t => {
  const disposable = { dispose() {} };
  let receive, visibility, dispose, message;
  const view = {
    visible: true,
    onDidChangeVisibility(fn) { visibility = fn; return disposable; },
    onDidDispose(fn) { dispose = fn; return disposable; },
    webview: {
      onDidReceiveMessage(fn) { receive = fn; return disposable; },
      postMessage(value) { message = value; }
    }
  };
  const git = { repositories: [], onDidOpenRepository: () => disposable, onDidCloseRepository: () => disposable };
  const vscode = {
    workspace: {
      getConfiguration: () => ({ get: () => false }),
      onDidChangeConfiguration: () => disposable
    },
    window: { onDidChangeActiveTextEditor: () => disposable },
    commands: { registerCommand() { return disposable; } }
  };
  const changes = require('../src/extension.ts').register(view, git, vscode);
  changes.collapseAll();
  assert.deepEqual(message, { type: 'collapseAll' });
  message = undefined;
  view.visible = false;
  changes.collapseAll();
  assert.equal(message, undefined);
  view.visible = true;
  visibility();
  receive({ type: 'ready' });
  dispose();
});

test('webview messages reject stale targets and report open failures', async t => {
  const disposable = { dispose() {} };
  let receive, visibility;
  const errors = [];
  const view = {
    visible: true,
    onDidChangeVisibility(fn) { visibility = fn; return disposable; },
    onDidDispose() { return disposable; },
    webview: { onDidReceiveMessage(fn) { receive = fn; return disposable; }, postMessage() {} }
  };
  const repo = {
    rootUri: { fsPath: '/repo', scheme: 'file' },
    state: { HEAD: { commit: 'a'.repeat(40) }, workingTreeChanges: [], indexChanges: [], untrackedChanges: [], onDidChange: () => disposable },
    diffBetweenWithStats2: async () => [{ uri: { fsPath: '/repo/a.ts', scheme: 'file' }, status: 5, insertions: 1, deletions: 1 }]
  };
  const git = {
    repositories: [repo], onDidOpenRepository: () => disposable, onDidCloseRepository: () => disposable,
    toGitUri: uri => ({ ...uri, scheme: 'git' })
  };
  const vscode = {
    workspace: { getConfiguration: () => ({ get: () => false }), onDidChangeConfiguration: () => disposable },
    window: { onDidChangeActiveTextEditor: () => disposable, showErrorMessage: message => errors.push(message), showWarningMessage() {} },
    commands: {
      registerCommand: () => disposable,
      executeCommand: async () => { throw Error('Open failed'); }
    },
    Uri: { parse: value => value }
  };
  require('../src/extension.ts').register(view, git, vscode);
  t.after(() => visibility());
  receive({ type: 'ready' });
  for (let i = 0; i < 4; i++) await new Promise(setImmediate);
  const message = { type: 'open', root: '/repo', id: '/repo/a.ts', base: 'a'.repeat(40), tip: 'b'.repeat(40), singleFile: true };
  await receive(message);
  assert.equal(errors.length, 0);
  message.base = undefined;
  message.tip = undefined;
  await receive(message);
  for (let i = 0; i < 4; i++) await new Promise(setImmediate);
  assert.match(errors.at(-1), /Open failed|multi-diff/);
  view.visible = false;
  await receive(message);
  assert.equal(errors.length, 1);
});

test('hidden view does not scan; bursts merge; hiding drops pending work', async t => {
  const repo = repository();
  let scans = 0;
  repo.diffBetweenWithStats2 = async () => {
    scans++;
    return [
      { uri: { fsPath: '/repo/src/a' }, status: 5, insertions: 1, deletions: 1 },
      { uri: { fsPath: '/repo/src/b' }, originalUri: { fsPath: '/repo/old' }, status: 3, insertions: 0, deletions: 0 }
    ];
  };
  const disposable = { dispose() {} };
  let status, visibility;
  repo.state.onDidChange = fn => { status = fn; return { dispose() { status = null; } }; };
  const followed = [];
  let receive, follow, close, roots, configure, indicators;
  let showFolders = false;
  const editor = (fsPath, scheme = 'file') => ({ document: { uri: { scheme, fsPath } } });
  const view = {
    visible: false,
    onDidChangeVisibility(fn) { visibility = fn; return disposable; },
    onDidDispose() {},
    webview: {
      onDidReceiveMessage(fn) { receive = fn; return disposable; },
      postMessage(m) {
        if (m.activeFile) followed.push(m.activeFile);
        if (m.roots) {
          roots = m.roots;
          indicators = m.showFolderIndicators;
        }
      }
    }
  };
  const git = {
    // VS Code wraps the same checkout in a new object on each access.
    get repositories() { return [{ ...repo }]; },
    onDidOpenRepository: () => disposable,
    onDidCloseRepository(fn) { close = fn; return disposable; }
  };
  t.mock.timers.enable({ apis: ['setTimeout'] });
  require('../src/extension.ts').register(view, git, {
    workspace: {
      getConfiguration: () => ({ get: () => showFolders }),
      onDidChangeConfiguration(fn) { configure = fn; return disposable; }
    },
    window: {
      activeTextEditor: editor('/repo/src/a'),
      onDidChangeActiveTextEditor(fn) { follow = fn; return disposable; }
    },
    commands: { registerCommand() { return disposable; } }
  });
  assert.equal(scans, 0);
  view.visible = true;
  visibility();
  receive({ type: 'ready' });
  await waitFor(() => indicators !== undefined, 'The initial review tree was not rendered.');
  assert.equal(indicators, false);
  showFolders = true;
  configure({ affectsConfiguration: key => key === 'reviewFlow.showFolderIndicators' });
  assert.equal(indicators, true);
  follow(editor('/repo/src/a'));
  follow(editor('/repo/old', 'git'));
  follow(editor('/outside'));
  assert.deepEqual(followed, ['/repo/src/a', '/repo/src/b']);
  assert.equal(scans, 1);
  for (let i = 0; i < 50; i++) status();
  t.mock.timers.tick(300);
  await waitFor(() => scans === 2, 'The queued Git scan did not finish.');
  assert.equal(scans, 2);
  status();
  view.visible = false;
  visibility();
  t.mock.timers.tick(1000);
  assert.equal(status, null);
  assert.equal(scans, 2);
  view.visible = true;
  visibility();
  receive({ type: 'ready' });
  await waitFor(() => scans === 3 && roots?.length === 1, 'The restored review tree was not rendered.');
  assert.deepEqual(roots.map(root => root.id), ['/repo']);
  assert.equal(scans, 3);
  close({ ...repo });
  assert.deepEqual(roots, []);
  assert.equal(status, null);
});
