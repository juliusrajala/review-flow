const { test } = require('node:test');
const assert = require('node:assert/strict');
const { openReview, closeReviewsOnTargetChange } = require('../src/multiDiff.ts');

function fixture() {
  const root = '/repo';
  const files = new Map();
  for (const [file, badge] of [['src/a', 'M'], ['src/b', 'R'], ['src/c', 'U'], ['src2/d', 'A'], ['gone', 'D']]) {
    const uri = root + '/' + file;
    files.set(uri, { name: file, badge, head: 'abc', change: { uri, originalUri: badge === 'R' ? '/repo/old' : uri } });
  }
  const entry = { tree: { id: root, name: 'repo' }, files };
  const git = { toGitUri: (uri, head) => head + ':' + uri };
  const vscode = { Uri: { parse: value => value }, commands: { executeCommand: (...args) => args } };
  const open = (id, singleFile = false) => openReview([entry], { id, root, singleFile }, git, vscode);
  return { entry, open, vscode };
}

test('file clicks reuse the repository diff and target the working file', async () => {
  const { entry, open } = fixture();
  const [command, all] = await open('/repo');
  assert.equal(command, '_workbench.openMultiDiffEditor');
  assert.deepEqual(all.resources, [
    { originalUri: 'abc:/repo/src/a', modifiedUri: '/repo/src/a' },
    { originalUri: 'abc:/repo/old', modifiedUri: '/repo/src/b' },
    { modifiedUri: '/repo/src/c' }, { modifiedUri: '/repo/src2/d' }, { originalUri: 'abc:/repo/gone' }
  ]);
  const [, clicked] = await open('/repo/src/b');
  assert.equal(clicked.resources, all.resources);
  assert.equal(clicked.multiDiffSourceUri, all.multiDiffSourceUri);
  assert.deepEqual(clicked.reveal, { modifiedUri: '/repo/src/b' });
  const [, deleted] = await open('/repo/gone');
  assert.equal(deleted.resources[0].originalUri, 'abc:/repo/gone');
  assert.equal(deleted.reveal, undefined);
  entry.files = new Map(entry.files);
  entry.files.delete('/repo/gone');
  assert.notEqual((await open('/repo'))[1].multiDiffSourceUri, all.multiDiffSourceUri);
  assert.equal(await open('/repo/gone'), undefined);
});

test('folder actions respect path boundaries and single-file actions bypass multi-diff', async () => {
  const { open } = fixture();
  const [, folder] = await open('/repo/src/');
  assert.equal(folder.resources.length, 3);
  assert.equal(await open('/outside/'), undefined);
  assert.deepEqual(await open('/repo/gone', true), ['vscode.open', 'abc:/repo/gone']);
  assert.deepEqual(await open('/repo/src/c', true), ['vscode.open', '/repo/src/c']);
});

test('target changes close only clean multi-file review tabs for that checkout', async () => {
  const { open, vscode } = fixture();
  const active = { tabs: [] };
  const split = { tabs: [] };
  const closed = [];
  vscode.window = { tabGroups: {
    activeTabGroup: active, all: [active, split],
    close: async (tabs, preserveFocus) => closed.push({ tabs, preserveFocus })
  } };
  let change;
  closeReviewsOnTargetChange(vscode, { onChange(fn) { change = fn; } });
  vscode.commands.executeCommand = async (_, diff) => {
    const tab = { label: diff.title + ' (3 files)', input: { textDiffs: [] } };
    active.tabs.push(tab);
    active.activeTab = tab;
    return tab;
  };
  const all = await open('/repo');
  const folder = await open('/repo/src/');
  split.tabs.push(active.tabs.pop());
  const dirty = await open('/repo/src2/');
  dirty.isDirty = true;
  active.tabs.push({ ...all }, { label: 'unrelated.js' });
  await change({ rootUri: { fsPath: '/other' } });
  assert.equal(closed.length, 0);
  await change({ rootUri: { fsPath: '/repo' } });
  assert.deepEqual(closed, [{ tabs: [all, folder], preserveFocus: true }]);
});

test('fall back to the single diff if the internal command fails', async t => {
  const { open, vscode } = fixture();
  t.mock.method(console, 'warn', () => {});
  vscode.commands.executeCommand = async (command, ...args) => {
    if (command === '_workbench.openMultiDiffEditor') throw Error('Unavailable');
    return [command, ...args];
  };
  const result = await open('/repo/src/b');
  assert.deepEqual(result.slice(0, 3), ['vscode.diff', 'abc:/repo/old', '/repo/src/b']);
});
