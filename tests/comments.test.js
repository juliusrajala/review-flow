const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, mkdir, writeFile, readFile, rm, symlink } = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { registerComments } = require('../src/comments.ts');
const { storeFor } = require('../src/store.ts');

// Build a temporary checkout, Git repo and VS Code mock for the comment tests.
async function setupCommentFixture(t, source) {
  const home = await mkdtemp(join(tmpdir(), 'local-reviews-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'checkout');
  const base = join(home, '.local/share/review-changes');
  const options = { cwd: root, encoding: 'utf8', env: { ...process.env, HOME: home } };
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [join(__dirname, '..', 'cli.js'), ...args], options));
  const status = () => execFileSync('git', ['status', '--porcelain', '-uall'], options);
  await mkdir(root);
  execFileSync('git', ['init', '-q', '-b', 'main'], options);
  const file = fsPath => ({ fsPath, scheme: 'file' });
  const uri = file(join(root, 'sample.js'));
  await writeFile(uri.fsPath, source);
  const before = status();
  const state = { HEAD: { name: 'main' }, workingTreeChanges: [], indexChanges: [], untrackedChanges: [{ uri }] };
  const repo = { rootUri: file(root), state };
  const git = { repositories: [repo], getRepository: () => repo, onDidOpenRepository() {}, onDidCloseRepository() {} };
  const doc = { uri, lineCount: 3, lineAt: i => ({ text: source.split('\n')[i] }) };
  const commands = {};
  const controller = { createCommentThread: (uri, range) => ({
    uri, range, dispose() {}, hide() { this.hidden = true; }
  }) };
  const vscode = {
    comments: { createCommentController: () => controller },
    commands: { registerCommand(name, run) { commands[name] = run; } },
    workspace: { openTextDocument: () => doc }, window: { showErrorMessage: assert.fail },
    CommentThreadState: {}, CommentMode: {}, CommentThreadCollapsibleState: { Collapsed: 0 },
    EventEmitter: class { fire() {} }, Uri: { file },
    Range: class { constructor(start, col, end) { this.start = { line: start }; this.end = { line: end }; } }
  };
  const subscriptions = [];
  t.after(() => subscriptions.forEach(sub => sub?.dispose?.()));
  const start = () => registerComments({ subscriptions }, vscode, git, {
    get: path => storeFor(path, base), current: () => undefined, onChange() {}
  });
  return { home, root, base, uri, source, before, doc, commands, controller, vscode, start, cli, status };
}

// Restore saved comments, resolve them externally, and confirm the store clears.
async function restoreAndResolve(t, fixture, recordId) {
  const { home, root, base, uri, source, before, commands, controller, vscode, start, cli, status } = fixture;
  const restored = new Promise(resolve => {
    controller.createCommentThread = (uri, range) => {
      const restored = { uri, range, dispose() {} };
      resolve(restored);
      return restored;
    };
  });
  const next = start();
  const saved = await restored;
  assert.equal(saved.comments[0].body, 'Why two?');
  const disposed = Promise.withResolvers();
  saved.dispose = disposed.resolve;
  const external = await storeFor(root, base);
  assert.equal(await external.resolve(recordId), true);
  await disposed.promise;
  assert.equal(next.counts.size, 0);
  const local = controller.createCommentThread(uri, new vscode.Range(1, 0, 1));
  await commands['reviewFlow.submit']({ thread: local, text: 'Local resolution' });
  local.collapsibleState = 1;
  await commands['reviewFlow.submit']({ thread: local, text: 'Reply without hide()' });
  assert.equal(local.collapsibleState, vscode.CommentThreadCollapsibleState.Collapsed);
  await commands['reviewFlow.resolve'](local);
  assert.equal(next.counts.size, 0);
  assert.deepEqual(cli('list'), []);
  assert.equal(status(), before);
  assert.equal(await readFile(uri.fsPath, 'utf8'), source);
  await assert.rejects(storeFor(root, join(root, 'reviews')), /outside/);
  const alias = join(home, 'redirect');
  await symlink(root, alias);
  await assert.rejects(storeFor(root, join(alias, 'private')), /outside/);
}

test('post, read, restore and resolve without changing the checkout', async t => {
  const text = 'one\ntwo\nthree';
  const fixture = await setupCommentFixture(t, text);
  const { home, root, base, uri, source, doc, commands, controller, vscode, start, cli } = fixture;
  const comments = start();
  assert.equal(controller.commentingRangeProvider.provideCommentingRanges(doc).length, 1);
  const thread = controller.createCommentThread(uri, new vscode.Range(1, 0, 1));
  await commands['reviewFlow.submit']({ thread, text: 'Why two?' });
  assert.equal(thread.collapsibleState, vscode.CommentThreadCollapsibleState.Collapsed);
  assert.equal(thread.hidden, undefined);
  await commands['reviewFlow.submit']({ thread, text: 'Please explain.' });
  assert.equal(thread.hidden, true);
  assert.equal(thread.contextValue, 'localOpen');
  assert.equal(comments.counts.get(uri.fsPath), 1);
  const [summary] = cli('list');
  const record = cli('show', summary.id.slice(0, 8));
  assert.deepEqual(record.context, { first: 1, lines: source.split('\n') });
  assert.equal(record.start, 2);
  assert.equal(record.file, 'sample.js');
  assert.equal(record.messages.length, 2);
  await assert.rejects(comments.addFlow({ uri, root: '/elsewhere', text: 'Not here' }), /outside/);
  const flowThread = await comments.addFlow({
    uri, root,
    flow: { title: 'Resolve a thread', callPath: 'reviewServer.js:call() → store.js:resolve()', symbol: 'store.js:resolve()', range: { start: 2, end: 2 }, side: 'working' },
    text: 'Why persist here?'
  });
  assert.equal(flowThread.contextValue, 'localOpen');
  assert.equal(flowThread.comments[0].body, 'Why persist here?');
  const flowRecord = await (await storeFor(root, base)).list().then(list => list.find(item => item.flow));
  assert.deepEqual(flowRecord.flow.callPath, 'reviewServer.js:call() → store.js:resolve()');
  assert.equal(flowRecord.messages[0], 'Why persist here?');
  const flowSummary = cli('list').find(item => item.id === flowRecord.id);
  assert.equal(flowSummary.flow.title, 'Resolve a thread');
  assert.equal(cli('show', flowSummary.id.slice(0, 8)).flow.callPath, 'reviewServer.js:call() → store.js:resolve()');
  await commands['reviewFlow.resolve'](flowThread);
  const other = join(home, 'second-checkout');
  await mkdir(other);
  assert.deepEqual(await (await storeFor(other, base)).list(), []);
  await restoreAndResolve(t, fixture, record.id);
});

test('failed flow comment saves preserve the editing draft', async t => {
  const home = await mkdtemp(join(tmpdir(), 'failed-comment-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'checkout');
  await mkdir(root);
  const uri = { fsPath: join(root, 'a.js'), scheme: 'file' };
  await writeFile(uri.fsPath, 'one\ntwo\n');
  const repo = { rootUri: { fsPath: root, scheme: 'file' }, state: { HEAD: { name: 'main', commit: 'abc' } } };
  const git = { repositories: [repo], getRepository: () => repo, onDidOpenRepository() {}, onDidCloseRepository() {} };
  let thread;
  const commands = {};
  const controller = {
    createCommentThread(uri, range) {
      thread = { uri, range, dispose() { this.disposed = true; } };
      return thread;
    }
  };
  const vscode = {
    comments: { createCommentController: () => controller },
    commands: { registerCommand(name, fn) { commands[name] = fn; return { dispose() {} }; } },
    workspace: { openTextDocument: async () => ({ uri, lineCount: 2, isDirty: false, lineAt: i => ({ text: ['one', 'two'][i] }) }) },
    window: { showErrorMessage() {} },
    CommentThreadState: { Unresolved: 0 }, CommentMode: { Editing: 0, Preview: 1 },
    CommentThreadCollapsibleState: { Collapsed: 0, Expanded: 1 },
    EventEmitter: class { fire() {} }, Uri: { file: fsPath => ({ fsPath, scheme: 'file' }) },
    Range: class { constructor(start, column, end) { this.start = { line: start }; this.end = { line: end }; } }
  };
  const subscriptions = [];
  t.after(() => subscriptions.forEach(item => item?.dispose?.()));
  let fail = true;
  const saved = [];
  const comments = registerComments({ subscriptions }, vscode, git, {
    get: async () => ({
      target: null,
      list: async () => saved,
      save: async record => {
        if (fail) throw Error('Disk full');
        saved.push(record);
      },
      onResolved: () => ({ close() {} })
    }),
    current: () => undefined,
    onChange: () => ({ dispose() {} })
  });
  await assert.rejects(comments.addFlow({
    uri, root,
    flow: { title: 'Flow', callPath: 'a.js:call()', symbol: 'a.js:call()', range: { start: 1, end: 1 }, side: 'working' },
    text: 'Keep this text'
  }), /Comment not saved.*Disk full/);
  assert.equal(thread.disposed, undefined);
  assert.equal(thread.collapsibleState, vscode.CommentThreadCollapsibleState.Expanded);
  assert.equal(thread.comments[0].body, 'Keep this text');
  assert.equal(thread.comments[0].mode, vscode.CommentMode.Editing);
  assert.equal(thread.contextValue, 'localDraft');
  fail = false;
  await commands['reviewFlow.submit']({ thread, text: '' });
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0].messages, ['Keep this text']);
  assert.equal(thread.contextValue, 'localOpen');
  assert.equal(thread.comments[0].mode, vscode.CommentMode.Preview);
});
