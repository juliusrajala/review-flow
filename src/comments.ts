import type { FSWatcher } from 'node:fs';

import { randomUUID } from 'node:crypto';
import { join, relative } from 'node:path';
import type { CommentReply, CommentThread, ExtensionContext, Range, TextDocument, Uri } from 'vscode';
import type { Git, Repository } from './git.ts';
import type { ReviewRecord, Store, Target } from './store.ts';
import type { flowContext } from './reviewFlow.ts';
import { tipUri, type Targets } from './targets.ts';
import { errorMessage } from './errors.ts';

type Flow = ReturnType<typeof flowContext>;
export type Comments = ReturnType<typeof registerComments>;

// The state registerComments shares between its helpers.
interface CommentState {
  vscode: typeof import('vscode');
  git: Git;
  targets: Targets;
  controller: ReturnType<typeof import('vscode').comments.createCommentController>;
  changed: import('vscode').EventEmitter<void>;
  records: Map<CommentThread, ReviewRecord>;
  stores: Map<string, Promise<Store | undefined>>;
  counts: Map<string, number>;
  watchers: Map<string, FSWatcher>;
  drafts: Map<CommentThread, { flow: Flow; text: string }>;
  report: (error: unknown) => void;
}

// Resolve a document URI to the repository and target that owns it.
function placeFor(state: CommentState, uri: Uri) {
  if (!['file', 'git'].includes(uri.scheme)) return;
  const file = uri.scheme === 'file' ? uri : state.vscode.Uri.file(uri.fsPath);
  const repo = state.git.getRepository(file);
  if (!repo) return;
  const root = repo.rootUri.fsPath;
  const target = state.targets.current(root)?.target ?? null;
  if (target) {
    if (uri.scheme !== 'git' || tipUri(state.git, file, target).toString() !== uri.toString()) return;
  } else if (uri.scheme !== 'file') return;
  return { repo, root, target };
}

// Show a saved record on its thread and update the per-file counts.
function displayRecord(state: CommentState, thread: CommentThread, record: ReviewRecord) {
  if (!state.records.has(thread)) {
    const file = thread.uri.fsPath;
    state.counts.set(file, (state.counts.get(file) ?? 0) + 1);
  }
  state.records.set(thread, record);
  thread.contextValue = 'localOpen';
  thread.state = state.vscode.CommentThreadState.Unresolved;
  thread.comments = record.messages.map(body => ({ body, author: { name: 'You' }, mode: state.vscode.CommentMode.Preview }));
}

// Drop a thread from the records and counts, then notify listeners.
function removeThread(state: CommentState, thread: CommentThread, notify = true) {
  if (!state.records.delete(thread)) return;
  const file = thread.uri.fsPath;
  const count = state.counts.get(file)! - 1;
  if (count) state.counts.set(file, count);
  else state.counts.delete(file);
  thread.dispose();
  if (notify) state.changed.fire();
}

// Close threads whose records were resolved in another window.
function watchResolutions(state: CommentState, root: string, store: Store) {
  if (state.watchers.has(root) || !state.stores.has(root)) return;
  const watcher = store.onResolved(record => {
    for (const [thread, saved] of state.records) {
      if (saved.id === record.id && thread.uri.fsPath === join(root, record.file)) removeThread(state, thread);
    }
  }, state.report);
  state.watchers.set(root, watcher);
}

// Build the comment thread for one saved record and show it.
function restoreRecord(state: CommentState, root: string, store: Store, record: ReviewRecord) {
  const file = state.vscode.Uri.file(join(root, record.file));
  const uri = store.target ? tipUri(state.git, file, store.target) : file;
  const range = new state.vscode.Range(record.start - 1, 0, record.end - 1, 0);
  const thread = state.controller.createCommentThread(uri, range, []);
  displayRecord(state, thread, record);
  thread.collapsibleState = state.vscode.CommentThreadCollapsibleState.Collapsed;
}

// Load the unresolved records for a repository into the comment UI.
function loadRepository(state: CommentState, repo: Repository) {
  const root = repo.rootUri.fsPath;
  if (repo.rootUri.scheme !== 'file' || state.stores.has(root)) return;
  const pending = state.targets.get(root).then(async store => {
    const list = (await store.list()).filter(record => !record.resolved);
    if (state.stores.get(root) !== pending) return;
    for (const record of list) restoreRecord(state, root, store, record);
    if (list.length) {
      watchResolutions(state, root, store);
      state.changed.fire();
    }
    return store;
  });
  state.stores.set(root, pending);
  pending.catch(state.report);
}

// Forget a repository and remove every thread that belongs to it.
function closeRepository(state: CommentState, repo: Repository) {
  const root = repo.rootUri.fsPath;
  state.stores.delete(root);
  state.watchers.get(root)?.close();
  state.watchers.delete(root);
  for (const [thread, record] of state.records) {
    if (join(root, record.file) === thread.uri.fsPath) removeThread(state, thread, false);
  }
  state.changed.fire();
}

// Offer the gutter on comparison editors and on changed files.
function setCommentingRangeProvider(state: CommentState) {
  state.controller.commentingRangeProvider = {
    provideCommentingRanges(doc) {
      const place = placeFor(state, doc.uri);
      if (!place) return;
      const range = new state.vscode.Range(0, 0, doc.lineCount - 1, 0);
      if (place.target) {
        // Only our comparison editors carry a matching target fragment.
        // Keep the gutter available when both sidebar views are hidden.
        return [range];
      }
      const repoState = place.repo.state;
      const changedFile = [repoState.workingTreeChanges, repoState.indexChanges, repoState.untrackedChanges]
        .some(group => group.some(change => change.uri.fsPath === doc.uri.fsPath));
      if (changedFile) return [range];
    }
  };
}

// The VS Code declarations do not include hide() in all supported versions.
async function collapseReply(state: CommentState, thread: CommentThread) {
  if ('hide' in thread && typeof thread.hide === 'function') await thread.hide();
  else thread.collapsibleState = state.vscode.CommentThreadCollapsibleState.Collapsed;
}

// Build the record to save, extending an existing thread or capturing a new one.
async function buildRecord(state: CommentState, thread: CommentThread, text: string, flow: Flow | undefined, target: Target | null, repo: Repository) {
  const previous = state.records.get(thread);
  if (previous) return { record: { ...previous, messages: [...previous.messages, text] }, previous };
  const record = capture(await state.vscode.workspace.openTextDocument(thread.uri), thread.range, repo, text, flow, target);
  return { record, previous: undefined };
}

// Save a reply or a new comment on a thread.
async function submitReply(state: CommentState, { thread, text }: CommentReply, flow?: Flow) {
  const draft = state.drafts.get(thread);
  if (draft) {
    flow = draft.flow;
    text = draft.text;
    state.drafts.delete(thread);
  }
  if (!text.trim()) return;
  const place = placeFor(state, thread.uri);
  if (!place) throw Error('Open the selected review target before commenting.');
  const { repo, root, target } = place;
  const pending = state.stores.get(root);
  const store = await pending;
  if (!store || store.target !== target || state.stores.get(root) !== pending) throw Error('The review target changed.');
  const { record, previous } = await buildRecord(state, thread, text, flow, target, repo);
  if (state.stores.get(root) !== pending) throw Error('The review target changed.');
  try {
    await store.save(record);
  } catch (error) {
    if (draft) state.drafts.set(thread, draft);
    throw error;
  }
  if (state.stores.get(root) !== pending) return;
  displayRecord(state, thread, record);
  watchResolutions(state, repo.rootUri.fsPath, store);
  state.changed.fire();
  // Send the first collapse with the comments. Hiding an empty draft deletes it.
  if (previous) await collapseReply(state, thread);
  else thread.collapsibleState = state.vscode.CommentThreadCollapsibleState.Collapsed;
}

// Keep a failed flow comment visible so the text is not lost.
function keepDraft(state: CommentState, thread: CommentThread, flow: Flow, text: string, error: unknown) {
  thread.comments = [{ body: text, author: { name: 'You' }, mode: state.vscode.CommentMode.Editing }];
  thread.collapsibleState = state.vscode.CommentThreadCollapsibleState.Expanded;
  thread.contextValue = 'localDraft';
  state.drafts.set(thread, { flow, text });
  throw Error('Comment not saved. Your draft is still open. Use Post Local Comment to retry. ' + errorMessage(error));
}

// Create a thread for a flow call and save its first comment.
async function addFlowComment(state: CommentState, { uri, root, flow, text }: { uri: Uri; root: string; flow: Flow; text: string }) {
  if (!text.trim()) throw Error('Enter a comment first.');
  if (placeFor(state, uri)?.root !== root) throw Error('The call is outside the report checkout.');
  const range = new state.vscode.Range(flow.range.start - 1, 0, flow.range.end - 1, 0);
  const thread = state.controller.createCommentThread(uri, range, []);
  // A new thread has no saved record and no context value yet. Match the
  // submit action and Enter keybinding, which expect commentThread == localDraft,
  // so the Post button shows and Enter submits before the first save. A failed
  // save keeps this value; displayRecord replaces it with localOpen after saving.
  thread.contextValue = 'localDraft';
  try {
    await submitReply(state, { thread, text }, flow);
    return thread;
  } catch (error) {
    // Keep the draft visible so a failed save does not silently lose text.
    keepDraft(state, thread, flow, text, error);
  }
}

// Mark a thread resolved in its store and remove it from the UI.
async function resolveThread(state: CommentState, thread: CommentThread) {
  const record = state.records.get(thread);
  if (!record) return;
  const place = placeFor(state, thread.uri);
  const store = place && await state.stores.get(place.root);
  if (!store) throw Error('Open the Git checkout before resolving.');
  await store.resolve(record.id);
  removeThread(state, thread);
}

// Register the comment commands and repository lifecycle hooks.
function registerCommentCommands(context: ExtensionContext, state: CommentState) {
  const { vscode, git } = state;
  const command = <T>(name: string, fn: (arg: T) => Promise<void>) => vscode.commands.registerCommand('reviewFlow.' + name, arg => fn(arg).catch(state.report));
  context.subscriptions.push(state.controller, state.changed,
    command('submit', (arg: CommentReply) => submitReply(state, arg)),
    command('resolve', (arg: CommentThread) => resolveThread(state, arg)),
    git.onDidOpenRepository(repo => loadRepository(state, repo)), git.onDidCloseRepository(repo => closeRepository(state, repo)), { dispose() {
      state.stores.clear();
      for (const watcher of state.watchers.values()) watcher.close();
      state.watchers.clear();
      state.drafts.clear();
    } });
  context.subscriptions.push(state.targets.onChange(repo => {
    closeRepository(state, repo);
    loadRepository(state, repo);
  }));
  git.repositories.forEach(repo => loadRepository(state, repo));
}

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
  const report = (error: unknown) => vscode.window.showErrorMessage('Review Flow: ' + errorMessage(error));

  const state: CommentState = { vscode, git, targets, controller, changed, records, stores, counts, watchers, drafts, report };
  setCommentingRangeProvider(state);
  registerCommentCommands(context, state);
  return { counts, onChange: changed.event, addFlow: (input: { uri: Uri; root: string; flow: Flow; text: string }) => addFlowComment(state, input) };
}

export { registerComments };
