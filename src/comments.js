const { randomUUID } = require('node:crypto');
const { join, relative } = require('node:path');
const { storeFor } = require('./store');

function capture(doc, range, repo, text, flow) {
  const start = range.start.line;
  const end = range.end.line;
  if (end >= doc.lineCount) throw Error('The review line range is stale.');
  const first = Math.max(0, start - 3);
  const last = Math.min(doc.lineCount - 1, end + 3);
  if (end - start >= 100) throw Error('Select at most 100 lines.');
  const lines = [];
  for (let i = first; i <= last; i++) {
    const line = doc.lineAt(i).text;
    if (line.length > 2000) throw Error('The review context includes a line longer than 2,000 characters.');
    lines.push(line);
  }
  const head = repo.state.HEAD;
  return {
    id: randomUUID(), created: new Date().toISOString(), resolved: false,
    file: relative(repo.rootUri.fsPath, doc.uri.fsPath), start: start + 1, end: end + 1,
    branch: head?.name, commit: head?.commit, unsaved: doc.isDirty,
    context: { first: first + 1, lines }, messages: [text],
    ...(flow ? { flow } : {})
  };
}

function registerComments(context, vscode, git, storage = storeFor) {
  const controller = vscode.comments.createCommentController('reviewChanges', 'Review Changes');
  const changed = new vscode.EventEmitter();
  const records = new Map();
  const stores = new Map();
  const counts = new Map();
  const watchers = new Map();
  const report = error => vscode.window.showErrorMessage('Review Changes: ' + error.message);

  function display(thread, record) {
    if (!records.has(thread)) {
      const file = thread.uri.fsPath;
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    records.set(thread, record);
    thread.contextValue = 'localOpen';
    thread.state = vscode.CommentThreadState.Unresolved;
    thread.comments = record.messages.map(body => ({ body, author: { name: 'You' }, mode: vscode.CommentMode.Preview }));
  }

  function remove(thread, notify = true) {
    if (!records.delete(thread)) return;
    const file = thread.uri.fsPath;
    const count = counts.get(file) - 1;
    if (count) counts.set(file, count);
    else counts.delete(file);
    thread.dispose();
    if (notify) changed.fire();
  }

  function watchResolutions(root, store) {
    if (watchers.has(root) || !stores.has(root)) return;
    const watcher = store.onResolved(record => {
      for (const [thread, saved] of records) {
        if (saved.id === record.id && thread.uri.fsPath === join(root, record.file)) remove(thread);
      }
    }, report);
    watchers.set(root, watcher);
  }

  function load(repo) {
    const root = repo.rootUri.fsPath;
    if (repo.rootUri.scheme !== 'file' || stores.has(root)) return;
    const pending = storage(root).then(async store => {
      const list = await store.list();
      if (stores.get(root) !== pending) return;
      for (const record of list) {
        if (record.resolved) continue;
        const uri = vscode.Uri.file(join(root, record.file));
        const range = new vscode.Range(record.start - 1, 0, record.end - 1, 0);
        const thread = controller.createCommentThread(uri, range, []);
        display(thread, record);
        thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
      }
      if (list.some(record => !record.resolved)) {
        watchResolutions(root, store);
        changed.fire();
      }
      return store;
    });
    stores.set(root, pending);
    pending.catch(report);
  }

  function close(repo) {
    const root = repo.rootUri.fsPath;
    stores.delete(root);
    watchers.get(root)?.close();
    watchers.delete(root);
    for (const [thread, record] of records) {
      if (join(root, record.file) === thread.uri.fsPath) remove(thread, false);
    }
    changed.fire();
  }

  controller.commentingRangeProvider = {
    provideCommentingRanges(doc) {
      if (doc.uri.scheme !== 'file') return;
      const state = git.getRepository(doc.uri)?.state;
      if (!state) return;
      const changed = [state.workingTreeChanges, state.indexChanges, state.untrackedChanges]
        .some(group => group.some(change => change.uri.fsPath === doc.uri.fsPath));
      if (changed) return [new vscode.Range(0, 0, doc.lineCount - 1, 0)];
    }
  };

  async function submit({ thread, text }, flow) {
    if (!text.trim()) return;
    const repo = git.getRepository(thread.uri);
    const store = await stores.get(repo?.rootUri.fsPath);
    if (!store) throw Error('Open the Git checkout before commenting.');
    const previous = records.get(thread);
    const record = previous
      ? { ...previous, messages: [...previous.messages, text] }
      : capture(await vscode.workspace.openTextDocument(thread.uri), thread.range, repo, text, flow);
    await store.save(record);
    display(thread, record);
    watchResolutions(repo.rootUri.fsPath, store);
    changed.fire();
    // Send the first collapse with the comments. Hiding an empty draft deletes it.
    if (previous) await thread.hide();
    else thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
  }

  async function addFlow({ uri, root, flow, text }) {
    if (!text?.trim()) throw Error('Enter a comment first.');
    if (uri.scheme !== 'file') throw Error('Flow comments require a working-tree file.');
    const repo = git.getRepository(uri);
    if (!repo || repo.rootUri.fsPath !== root) throw Error('The call is outside the report checkout.');
    const range = new vscode.Range(flow.range.start - 1, 0, flow.range.end - 1, 0);
    const thread = controller.createCommentThread(uri, range, []);
    try {
      await submit({ thread, text }, flow);
      return thread;
    } catch (error) {
      thread.dispose();
      throw error;
    }
  }

  async function resolve(thread) {
    const record = records.get(thread);
    if (!record) return;
    const store = await stores.get(git.getRepository(thread.uri)?.rootUri.fsPath);
    if (!store) throw Error('Open the Git checkout before resolving.');
    await store.resolve(record.id);
    remove(thread);
  }

  const command = (name, fn) => vscode.commands.registerCommand('reviewChanges.' + name, arg => fn(arg).catch(report));
  context.subscriptions.push(controller, changed, command('submit', submit), command('resolve', resolve),
    git.onDidOpenRepository(load), git.onDidCloseRepository(close), { dispose() {
      stores.clear();
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
    } });
  git.repositories.forEach(load);
  return { counts, onChange: changed.event, addFlow };
}

module.exports = { registerComments };
