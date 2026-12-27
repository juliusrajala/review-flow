import type { FSWatcher } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import type { CommentReply, CommentThread, ExtensionContext, Range, TextDocument, Uri } from 'vscode';
import type { Git, Repository } from './git.ts';
import type { ReviewRecord, Store, Target } from './store.ts';
import type { Targets } from './targets.ts';
import type { flowContext } from './reviewFlow.ts';
import { tipUri } from './targets.ts';

type Flow = ReturnType<typeof flowContext>;
export type Comments = ReturnType<typeof registerComments>;

function capture(doc: TextDocument, range: Range | undefined, repo: Repository, text: string, flow: Flow | undefined, target: Target | null): ReviewRecord {
  if (!range) throw Error('Select a review line first.');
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
    ...(target ? { target, commit: target.tip } : { branch: head?.name, commit: head?.commit }),
    unsaved: doc.isDirty,
    context: { first: first + 1, lines }, messages: [text],
    ...(flow ? { flow } : {})
  };
}

function registerComments(context: ExtensionContext, vscode: typeof import('vscode'), git: Git, targets: Targets) {
  const controller = vscode.comments.createCommentController('reviewFlow', 'Review Flow');
  const changed = new vscode.EventEmitter<void>();
  const records = new Map<CommentThread, ReviewRecord>();
  const stores = new Map<string, Promise<Store | undefined>>();
  const counts = new Map<string, number>();
  const watchers = new Map<string, FSWatcher>();
  const drafts = new Map<CommentThread, { flow: Flow; text: string }>();
  const report = (error: unknown) => vscode.window.showErrorMessage('Review Flow: ' + (error instanceof Error ? error.message : String(error)));

  function location(uri: Uri) {
    if (!['file', 'git'].includes(uri.scheme)) return;
    const file = uri.scheme === 'file' ? uri : vscode.Uri.file(uri.fsPath);
    const repo = git.getRepository(file);
    if (!repo) return;
    const root = repo.rootUri.fsPath;
    const target = targets.current(root)?.target ?? null;
    if (target) {
      if (uri.scheme !== 'git' || tipUri(git, file, target).toString() !== uri.toString()) return;
    } else if (uri.scheme !== 'file') return;
    return { repo, root, target };
  }

  function display(thread: CommentThread, record: ReviewRecord) {
    if (!records.has(thread)) {
      const file = thread.uri.fsPath;
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
    records.set(thread, record);
    thread.contextValue = 'localOpen';
    thread.state = vscode.CommentThreadState.Unresolved;
    thread.comments = record.messages.map(body => ({ body, author: { name: 'You' }, mode: vscode.CommentMode.Preview }));
  }

  function remove(thread: CommentThread, notify = true) {
    if (!records.delete(thread)) return;
    const file = thread.uri.fsPath;
    const count = counts.get(file)! - 1;
    if (count) counts.set(file, count);
    else counts.delete(file);
    thread.dispose();
    if (notify) changed.fire();
  }

  function watchResolutions(root: string, store: Store) {
    if (watchers.has(root) || !stores.has(root)) return;
    const watcher = store.onResolved(record => {
      for (const [thread, saved] of records) {
        if (saved.id === record.id && thread.uri.fsPath === join(root, record.file)) remove(thread);
      }
    }, report);
    watchers.set(root, watcher);
  }

  function load(repo: Repository) {
    const root = repo.rootUri.fsPath;
    if (repo.rootUri.scheme !== 'file' || stores.has(root)) return;
    const pending = targets.get(root).then(async store => {
      const list = await store.list();
      if (stores.get(root) !== pending) return;
      for (const record of list) {
        if (record.resolved) continue;
        const file = vscode.Uri.file(join(root, record.file));
        const uri = store.target ? tipUri(git, file, store.target) : file;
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

  function close(repo: Repository) {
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
      const place = location(doc.uri);
      if (!place) return;
      if (place.target) {
        // Only our comparison editors carry a matching target fragment.
        // Keep the gutter available when both sidebar views are hidden.
        return [new vscode.Range(0, 0, doc.lineCount - 1, 0)];
      }
      const state = place.repo.state;
      const changed = [state.workingTreeChanges, state.indexChanges, state.untrackedChanges]
        .some(group => group.some(change => change.uri.fsPath === doc.uri.fsPath));
      if (changed) return [new vscode.Range(0, 0, doc.lineCount - 1, 0)];
    }
  };

  // The VS Code declarations do not include hide() in all supported versions.
  async function collapseReply(thread: CommentThread) {
    if ('hide' in thread && typeof thread.hide === 'function') await thread.hide();
    else thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
  }

  async function submit({ thread, text }: CommentReply, flow?: Flow) {
    const draft = drafts.get(thread);
    if (draft) {
      flow = draft.flow;
      text = draft.text;
      drafts.delete(thread);
    }
    if (!text.trim()) return;
    const place = location(thread.uri);
    if (!place) throw Error('Open the selected review target before commenting.');
    const { repo, root, target } = place;
    const pending = stores.get(root);
    const store = await pending;
    if (!store || store.target !== target || stores.get(root) !== pending) throw Error('The review target changed.');
    const previous = records.get(thread);
    const record = previous
      ? { ...previous, messages: [...previous.messages, text] }
      : capture(await vscode.workspace.openTextDocument(thread.uri), thread.range, repo, text, flow, target);
    if (stores.get(root) !== pending) throw Error('The review target changed.');
    try {
      await store.save(record);
    } catch (error) {
      if (draft) drafts.set(thread, draft);
      throw error;
    }
    if (stores.get(root) !== pending) return;
    display(thread, record);
    watchResolutions(repo.rootUri.fsPath, store);
    changed.fire();
    // Send the first collapse with the comments. Hiding an empty draft deletes it.
    if (previous) await collapseReply(thread);
    else thread.collapsibleState = vscode.CommentThreadCollapsibleState.Collapsed;
  }

  async function addFlow({ uri, root, flow, text }: { uri: Uri; root: string; flow: Flow; text: string }) {
    if (!text?.trim()) throw Error('Enter a comment first.');
    if (location(uri)?.root !== root) throw Error('The call is outside the report checkout.');
    const range = new vscode.Range(flow.range.start - 1, 0, flow.range.end - 1, 0);
    const thread = controller.createCommentThread(uri, range, []);
    try {
      await submit({ thread, text }, flow);
      return thread;
    } catch (error) {
      // Keep the draft visible so a failed save does not silently lose text.
      thread.comments = [{ body: text, author: { name: 'You' }, mode: vscode.CommentMode.Editing }];
      thread.collapsibleState = vscode.CommentThreadCollapsibleState.Expanded;
      thread.contextValue = 'localDraft';
      drafts.set(thread, { flow, text });
      throw Error('Comment not saved. Your draft is still open. Use Post Local Comment to retry. ' + (error instanceof Error ? error.message : String(error)));
    }
  }

  async function resolve(thread: CommentThread) {
    const record = records.get(thread);
    if (!record) return;
    const place = location(thread.uri);
    const store = place && await stores.get(place.root);
    if (!store) throw Error('Open the Git checkout before resolving.');
    await store.resolve(record.id);
    remove(thread);
  }

  const command = <T>(name: string, fn: (arg: T) => Promise<void>) => vscode.commands.registerCommand('reviewFlow.' + name, arg => fn(arg).catch(report));
  context.subscriptions.push(controller, changed, command('submit', submit), command('resolve', resolve),
    git.onDidOpenRepository(load), git.onDidCloseRepository(close), { dispose() {
      stores.clear();
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      drafts.clear();
    } });
  context.subscriptions.push(targets.onChange(repo => {
    close(repo);
    load(repo);
  }));
  git.repositories.forEach(load);
  return { counts, onChange: changed.event, addFlow };
}

export { registerComments };
