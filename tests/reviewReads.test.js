const test = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtemp, mkdir, writeFile, rm, rename } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { dispatch } = require('../reviewServer');
const { storeFor } = require('../src/store.ts');

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'review-reads-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'work');
  await mkdir(root);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', '-c', 'commit.gpgSign=false', ...args], { cwd: root, encoding: 'utf8' }).trim();
  const write = (file, data) => writeFile(join(root, file), data);
  function commit(message) {
    git('add', '-A');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }
  git('init', '-q');
  await write('file.js', 'before\n');
  await write('old file', 'renamed\n');
  await write('gone', 'deleted');
  await write('unchanged', 'context\n');
  const base = commit('base');
  await write('file.js', 'after\nline two\nlast');
  await rename(join(root, 'old file'), join(root, 'new file'));
  await rm(join(root, 'gone'));
  await write('binary', Buffer.from([0, 1, 2]));
  await write('*.js', 'literal\n');
  await write('long', 'abc\n'.repeat(201));
  const tip = commit('tip');
  git('checkout', '-q', base);
  await write('file.js', 'local edits');
  await write('private', 'not in git');
  const store = await storeFor(root, join(dir, 'reviews'));
  await store.select({ kind: 'github', base, tip, label: '#42' }, { head: tip, title: 'PR' });
  async function call(name, args, expectError = false) {
    const { result } = await dispatch(store, { method: 'tools/call', params: { name, arguments: args }, id: 1 });
    const value = JSON.parse(result.content[0].text);
    assert.equal(result.isError, expectError, String(value));
    return value;
  }
  return { call, base, tip, store };
}

test('MCP lists pinned changes and returns literal per-file patches, including renames', async t => {
  const { call, base, tip } = await fixture(t);
  const result = await call('review_changes');
  assert.equal(result.base, base);
  assert.equal(result.tip, tip);
  assert.equal(result.total, 6);
  assert.deepEqual(result.files.find(f => f.status === 'renamed'), { file: 'new file', oldFile: 'old file', status: 'renamed' });
  assert.match((await call('review_changes', { file: 'new file' })).patch, /rename from old file/);
  const { patch } = await call('review_changes', { file: 'file.js' });
  assert.match(patch, /-before\n\+after/);
  assert.doesNotMatch(patch, /local edits/);
  assert.doesNotMatch((await call('review_changes', { file: '*.js' })).patch, /file.js/);
  assert.equal((await call('review_changes', { offset: 2 })).files.length, 4);
  const first = await call('review_changes', { file: 'long' });
  assert.equal(first.nextLine, 201);
  assert.match((await call('review_changes', { file: 'long', startLine: first.nextLine })).patch, /^\+abc/);
});

test('MCP reads either side, unchanged context, exact line ranges and continued text', async t => {
  const { call } = await fixture(t);
  const read = args => call('review_file', args);
  assert.equal((await read({ file: 'file.js' })).text, 'after\nline two\nlast');
  assert.equal((await read({ file: 'file.js', startLine: 2, endLine: 2 })).text, 'line two\n');
  assert.equal((await read({ file: 'file.js', side: 'base' })).text, 'before\n');
  assert.equal((await read({ file: 'unchanged' })).text, 'context\n');
  assert.equal((await read({ file: 'gone', side: 'base' })).text, 'deleted');
  const { nextLine } = await read({ file: 'long' });
  assert.equal(nextLine, 201);
  assert.equal((await read({ file: 'long', startLine: nextLine })).text, 'abc\n');
});

test('MCP rejects arbitrary revisions, local paths, missing files, binary text and invalid ranges', async t => {
  const { call, store } = await fixture(t);
  for (const file of ['../other', '/etc/passwd', '.git/config', 'private', 'gone', 'binary', '']) {
    await call('review_file', { file }, true);
  }
  for (const args of [{ tip: 'HEAD' }, { side: 'HEAD' }, { startLine: 0 }, { startLine: 4 }, { endLine: 1, startLine: 2 }]) {
    await call('review_file', { file: 'file.js', ...args }, true);
  }
  await call('review_changes', { file: 'unchanged' }, true);
  await call('review_changes', { offset: -1 }, true);
  await store.select(null);
  await call('review_changes', {}, true);
  await call('review_file', { file: 'file.js' }, true);
});
