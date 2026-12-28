import { createHash, randomUUID } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { mkdir, open, readFile, readdir, realpath, rename, rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, isAbsolute } from 'node:path';
import { createContextStore, type PullRequest } from './context.ts';
import { validateReport, type FlowReport, type flowContext } from './reviewFlow.ts';

export interface Target {
  kind: 'branch' | 'commits' | 'github';
  base: string;
  tip: string;
  label: string;
}

export interface ReviewRecord {
  id: string;
  file: string;
  created: string;
  resolved: boolean;
  messages: string[];
  start: number;
  end: number;
  branch?: string;
  commit?: string;
  target?: Target;
  unsaved: boolean;
  context: { first: number; lines: string[] };
  flow?: ReturnType<typeof flowContext>;
}

export type Store = ReturnType<typeof recordsAt>;
export type Checkout = Awaited<ReturnType<typeof storeFor>>;
type ReportError = (error: unknown) => void;

const threadId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function inside(root: string, file: string) {
  const path = relative(root, file);
  return path && path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

// Resolve existing parents before mkdir can create anything in the checkout.
async function storagePath(path: string): Promise<string> {
  try {
    return await realpath(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT' || dirname(path) === path) throw error;
    return join(await storagePath(dirname(path)), basename(path));
  }
}

const commitId = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

// Check a record before it is written to or read from disk.
function validateRecord(root: string, record: ReviewRecord) {
  if (typeof record.id !== 'string' || !threadId.test(record.id) || !record.file || isAbsolute(record.file) ||
      !inside(root, join(root, record.file))) throw Error('Invalid review record.');
  return record;
}

function validateTarget(target: Target | null) {
  if (target === null) return;
  if (!target || !['branch', 'commits', 'github'].includes(target.kind) ||
      ![target.base, target.tip].every(id => typeof id === 'string' && commitId.test(id)) ||
      typeof target.label !== 'string' || /[\x00-\x1f]/.test(target.label) || target.label.length > 1024) {
    throw Error('Invalid review target. Select a comparison again.');
  }
}

// Replace snapshots atomically. Readers never see a partially written report.
async function replace(dir: string, name: string, value: unknown) {
  const temp = join(dir, name + '.' + randomUUID() + '.tmp');
  const handle = await open(temp, 'wx', 0o600);
  try {
    await handle.writeFile(JSON.stringify(value));
    await handle.sync();
    await rename(temp, join(dir, name));
  } finally {
    await handle.close();
    await rm(temp, { force: true });
  }
}

async function storeFor(checkout: string, base = join(homedir(), '.local/share/review-changes')) {
  const root = await realpath(checkout);
  const key = createHash('sha256').update(root).digest('hex');
  if (!isAbsolute(base)) throw Error('Review storage needs an absolute path.');
  const dir = join(await storagePath(base), key);
  if (inside(root, dir) || root === dir) throw Error('Review storage must be outside the checkout.');
  if (await storagePath(dir) !== dir) throw Error('Unsafe review directory.');

  const working = recordsAt(root, dir, null);
  async function active() {
    let target: Target | null;
    try {
      target = JSON.parse(await readFile(join(dir, 'target.snapshot'), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return working;
      throw error;
    }
    // Earlier PR selections used the branch kind and a generated PR label.
    if (target?.kind === 'branch' && /^#\d+ · .+ → .+$/.test(target.label)) target.kind = 'github';
    return forTarget(target);
  }

  async function forTarget(target: Target | null) {
    validateTarget(target);
    if (!target) return working;
    const scoped = join(dir, target.base + '-' + target.tip);
    if (await storagePath(scoped) !== scoped) throw Error('Unsafe comparison directory.');
    return recordsAt(root, scoped, target);
  }

  async function select(target: Target | null, pr?: PullRequest) {
    validateTarget(target);
    if ((target?.kind === 'github') !== !!pr) throw Error('A GitHub target needs its PR description.');
    if (pr && pr.head !== target?.tip) throw Error('PR head does not match the review target.');
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (await realpath(dir) !== dir) throw Error('Unsafe review directory.');
    // Publish the selection only after the comparison has its context.
    if (pr) await (await forTarget(target)).savePullRequest(pr);
    await replace(dir, 'target.snapshot', target);
  }

  async function watchTarget(refresh: () => void, report: ReportError) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const watcher = watch(dir, { persistent: false }, (_, name) => {
      if (!name || name === 'target.snapshot') refresh();
    });
    watcher.on('error', report);
    return watcher;
  }

  return { ...working, active, select, watchTarget };
}

function watchSnapshot<T>(dir: string, names: string[], load: () => Promise<T>, notify: (value: T) => void, report: ReportError) {
  let closed = false;
  let watcher: FSWatcher | undefined;
  let version = 0;
  async function callback(_?: string, name?: string | null) {
    if (closed || (name && !names.includes(name))) return;
    const ticket = ++version;
    try {
      const value = await load();
      if (!closed && ticket === version) notify(value);
    } catch (error) {
      if (!closed && ticket === version) report(error);
    }
  }
  // Create the private directory before watching. The initial read also
  // captures a publication that happens while this setup is in progress.
  const ready = mkdir(dir, { recursive: true, mode: 0o700 }).then(() => {
    if (closed) return;
    watcher = watch(dir, { persistent: false }, callback);
    watcher.on('error', report);
    return callback();
  });
  ready.catch(error => { if (!closed) report(error); });
  return { ready, close() { closed = true; watcher?.close(); watcher = undefined; } };
}

// Build the flow snapshot store for one directory and selection.
function createFlowStore(dir: string, selection: Target | null) {
  async function saveFlow(input: unknown) {
    const report = validateReport(input);
    if (report.tip !== selection?.tip || (selection && report.base !== selection.base)) {
      throw Error('Review target changed. Check review_target before publishing.');
    }
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const target = await realpath(dir);
    if (target !== dir) throw Error('Unsafe review directory.');
    await replace(target, 'flow.snapshot', report);
    return report;
  }

  async function loadFlow() {
    try {
      return validateReport(JSON.parse(await readFile(join(dir, 'flow.snapshot'), 'utf8')));
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  }

  async function clearFlow() {
    let target;
    try {
      target = await realpath(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw error;
    }
    if (target !== dir) throw Error('Unsafe review directory.');
    try {
      await rm(join(target, 'flow.snapshot'));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return false;
      throw error;
    }
  }

  function onFlowChange(notify: (value: FlowReport | null) => void, report: ReportError) {
    return watchSnapshot(dir, ['flow.snapshot'], loadFlow, notify, report);
  }

  return { saveFlow, loadFlow, clearFlow, onFlowChange };
}

// Build the read and write access for one record directory.
function createRecordAccess(root: string, dir: string) {
  // Read and validate one record, or return undefined when it is missing.
  async function get(id: string) {
    if (typeof id !== 'string' || !threadId.test(id)) return;
    try {
      const record = validateRecord(root, JSON.parse(await readFile(join(dir, id + '.json'), 'utf8')));
      if (record.id !== id) throw Error('Review ID mismatch.');
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
    }
  }

  // Write a record through a temporary file so readers never see a partial write.
  async function update(id: string, change: (current?: ReviewRecord) => ReviewRecord) {
    const target = await realpath(dir);
    if (target !== dir) throw Error('Unsafe review directory.');
    const temp = join(target, id + '.tmp');
    const handle = await open(temp, 'wx', 0o600);
    let published = false;
    try {
      const current = await get(id);
      const record = change(current);
      if (record === current) return;
      await handle.writeFile(JSON.stringify(record));
      await rename(temp, join(target, id + '.json'));
      published = true;
    } finally {
      await handle.close();
      if (!published) await rm(temp, { force: true });
    }
  }

  return { get, update };
}

// Build the record store for one directory and selection.
function createRecordStore(root: string, dir: string, selection: Target | null) {
  const { get, update } = createRecordAccess(root, dir);

  // Read every saved record and sort them by creation time.
  async function list() {
    let names;
    try {
      names = await readdir(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
      throw error;
    }
    const records = [];
    for (const name of names.filter(name => name.endsWith('.json'))) {
      const record = await get(name.slice(0, -5));
      if (record) records.push(record);
    }
    return records.sort((a, b) => a.created.localeCompare(b.created));
  }

  async function save(record: ReviewRecord) {
    validateRecord(root, record);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await update(record.id, current => {
      if (current?.resolved) throw Error('This review thread is already resolved.');
      // Two windows can both start a reply from the same saved thread.
      if (current && (record.messages.length !== current.messages.length + 1 ||
          current.messages.some((message, index) => record.messages[index] !== message))) {
        throw Error('This thread changed in another window. Reload before replying.');
      }
      return record;
    });
  }

  async function resolve(id: string) {
    const existing = await get(id);
    if (!existing) return false;
    if (existing.resolved) return true;
    await update(id, record => {
      if (!record) throw Error('Review thread not found.');
      return record.resolved ? record : { ...record, resolved: true };
    });
    return true;
  }

  function onResolved(notify: (record: ReviewRecord) => void, report: ReportError) {
    const watcher = watch(dir, { persistent: false }, (_, name) => {
      if (!name?.endsWith('.json')) return;
      get(name.slice(0, -5)).then(record => {
        if (record?.resolved) notify(record);
      }).catch(report);
    });
    watcher.on('error', report);
    return watcher;
  }

  const flow = createFlowStore(dir, selection);
  const context = createContextStore(dir, selection, replace, watchSnapshot);

  return { root, target: selection, list, get, save, resolve, onResolved, ...flow, ...context };
}

function recordsAt(root: string, dir: string, selection: Target | null) {
  return createRecordStore(root, dir, selection);
}

export { storeFor, type replace, type watchSnapshot };
