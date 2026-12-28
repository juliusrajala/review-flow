const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { storeFor } = require('../src/store.ts');
const { dispatch } = require('../src/reviewServer.ts');
const { attachContext, registerContextView } = require('../src/contextView.ts');
const { section } = require('../src/contextHtml.ts');

const base = '1'.repeat(40);
const tip = '2'.repeat(40);
const note = { base, title: 'Why', description: '## Approach\n- **Check** `paths`' };
const target = { base, tip, kind: 'commits', label: 'one → two' };
const pr = { title: 'PR', head: tip, author: 'user', number: 42, url: 'https://github.com/o/r/pull/42', description: 'Details' };

async function checkout(t) {
  const dir = await mkdtemp(join(tmpdir(), 'review-context-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = join(dir, 'work');
  await mkdir(root);
  return storeFor(root, join(dir, 'reviews'));
}

test('MCP writes only agent context and follows the selected commit pair', async t => {
  const store = await checkout(t);
  async function call(name, args) {
    const { result } = await dispatch(store, { method: 'tools/call', params: { name, arguments: args }, id: 1 });
    return result.isError ? null : JSON.parse(result.content[0].text);
  }
  await writeFile(await store.editNotes(), 'Human');
  const publish = args => call('review_publish_context', args);
  assert.ok(await publish({ ...note, base: null }));
  assert.ok(await publish(note));
  for (const bad of [{ tip }, { base: 'short' }, { manual: 'overwrite' }, { title: ' ' }, { description: 'x'.repeat(12001) }]) {
    assert.equal(await publish({ ...note, ...bad }), null);
  }
  const local = await call('review_context');
  assert.equal(local.manual, 'Human');
  assert.equal(local.github, null);
  assert.equal(local.agent.description, note.description);
  await store.select(target);
  assert.deepEqual(await call('review_context'), { agent: null, manual: '', github: null });
  assert.equal(await publish(note), null);
  assert.equal(await publish({ ...note, base: tip, tip }), null);
  assert.ok(await publish({ ...note, tip }));
  await store.select(null);
  assert.deepEqual(await call('review_context'), local);
  await store.select(target);
  const comparison = await store.active();
  await writeFile(await comparison.editNotes(), 'Local only');
  await store.select({ ...target, kind: 'github' }, pr);
  assert.equal((await call('review_target')).kind, 'github');
  assert.deepEqual(await call('review_context'), { manual: '', agent: null, github: pr });
  assert.equal(await publish({ ...note, tip }), null);
  const review = await store.active();
  await assert.rejects(review.editNotes(), /read-only/);
  await assert.rejects(review.savePullRequest({ ...pr, head: base }), /head changed/);
  await store.select(target);
  const restored = await call('review_context');
  assert.equal(restored.manual, 'Local only');
  assert.equal(restored.agent.title, note.title);
  assert.equal(restored.github, null);
});

test('watcher reads existing notes and sees atomic agent updates', async t => {
  const store = await checkout(t);
  await writeFile(await store.editNotes(), 'Intro');
  await store.editNotes();
  const next = Promise.withResolvers();
  const watcher = store.onContextChange(value => {
    assert.equal(value.manual, 'Intro');
    if (value.agent) next.resolve(value.agent.title);
  }, next.reject);
  t.after(() => watcher.close());
  await watcher.ready;
  await store.saveContext(note);
  assert.equal(await next.promise, note.title);
});

test('untrusted Markdown cannot add scripts, images or command links', () => {
  const html = section('<repo>', { agent: note, manual: '<script>bad()</script>', github: {
    ...pr, url: 'command:bad', description: '<img src=x>\n```\n<b>\n```'
  } }, base, true);
  assert.doesNotMatch(html, /<script|<img|<repo>|command:/);
  assert.match(html, /<strong>Check<\/strong> <code>paths<\/code>/);
  assert.match(html, /another revision/);
  assert.match(html, /stale/);
});

test('Context tracks local changes, switches targets and releases hidden views', () => {
  let notify, sync, visibility, dispose, closed = 0;
  const store = { onContextChange(fn) { notify = fn; return { close() { closed++; } }; } };
  const entry = { rootPath: '/work', store, head: base, fingerprints: new Map() };
  const entries = new Map([['/work', entry]]);
  const snapshots = { subscribe(fn) { sync = fn; fn(entries); return () => {}; } };
  const view = { visible: true, webview: {}, onDidChangeVisibility(fn) { visibility = fn; return { dispose() {} }; }, onDidDispose(fn) { dispose = fn; } };
  attachContext(view, snapshots, { repositories: [] });
  notify({ manual: '', agent: { ...note, published: 'now' }, github: pr });
  assert.doesNotMatch(view.webview.html, /stale/);
  entry.fingerprints.set('a', 'changed');
  sync(entries);
  assert.match(view.webview.html, /stale/);
  entries.set('/work', { ...entry, target });
  sync(entries);
  assert.equal(closed, 1);
  assert.doesNotMatch(view.webview.html, /Approach/);
  view.visible = false;
  visibility();
  dispose();
  assert.equal(closed, 2);
});

test('Context command edits private notes for local reviews', async t => {
  const store = await checkout(t);
  const actions = {};
  const repo = { rootUri: { scheme: 'file', fsPath: '/work' }, state: { HEAD: { commit: base }, remotes: [] } };
  let opened;
  const vscode = { Uri: { file: path => path }, commands: { registerCommand(name, fn) { actions[name] = fn; } }, window: {
    registerWebviewViewProvider() {}, showTextDocument(path) { opened = path; }
  } };
  registerContextView({ subscriptions: [] }, vscode, { repositories: [repo] }, { get: () => store, current: () => store }, {});
  await actions['reviewFlow.editContext']();
  assert.equal(opened, await store.editNotes());
});
