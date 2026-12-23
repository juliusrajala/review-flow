const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm, writeFile, symlink } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { review } = require('../src/review');

test('icon lookup prefers exact names, compound extensions and named folders', () => {
  const { iconKeys } = require('../src/icons');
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
  require('../src/snapshots').collect(root, files);
  const tree = require('../src/extension').serialize(root, '/repo');
  const [lib, b] = tree.children[0].children;
  assert.equal(lib.children[0].id, '/repo/src/lib/a');
  assert.equal(b.badge, 'D');
  assert.equal(files.get(b.id).head, 'abc');
  assert.ok(!('change' in b));
  assert.deepEqual([root.added, root.removed], [8, 7]);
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
  const snapshots = require('../src/snapshots').createSnapshots({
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
  require('../src/extension').register(view, git, {
    workspace: {
      getConfiguration: () => ({ get: () => showFolders }),
      onDidChangeConfiguration(fn) { configure = fn; return disposable; }
    },
    window: {
      activeTextEditor: editor('/repo/src/a'),
      onDidChangeActiveTextEditor(fn) { follow = fn; return disposable; }
    }
  });
  assert.equal(scans, 0);
  view.visible = true;
  visibility();
  receive({ type: 'ready' });
  await new Promise(setImmediate);
  assert.equal(indicators, false);
  showFolders = true;
  configure({ affectsConfiguration: key => key === 'reviewChanges.showFolderIndicators' });
  assert.equal(indicators, true);
  follow(editor('/repo/src/a'));
  follow(editor('/repo/old', 'git'));
  follow(editor('/outside'));
  assert.deepEqual(followed, ['/repo/src/a', '/repo/src/b']);
  assert.equal(scans, 1);
  for (let i = 0; i < 50; i++) status();
  t.mock.timers.tick(300);
  await new Promise(setImmediate);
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
  await new Promise(setImmediate);
  assert.deepEqual(roots.map(root => root.id), ['/repo']);
  assert.equal(scans, 3);
  close({ ...repo });
  assert.deepEqual(roots, []);
  assert.equal(status, null);
});
