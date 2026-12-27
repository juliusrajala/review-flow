const { relative, basename } = require('node:path');
const { open, readFile } = require('node:fs/promises');
const { constants } = require('node:fs');
const { createHash } = require('node:crypto');

// Status values from the VS Code Git extension.
const status = { 1: 'A', 3: 'R', 5: 'M', 6: 'D', 7: 'U' };

async function countNewFile(path, budget) {
  if (budget.files-- <= 0 || !budget.bytes) return;
  let file;
  try {
    file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > Math.min(256 * 1024, budget.bytes)) return;
    budget.bytes -= stat.size;
    const data = Buffer.alloc(stat.size);
    const { bytesRead } = await file.read(data);
    if (bytesRead !== stat.size || data.includes(0)) return;
    let lines = data.length && data.at(-1) !== 10 ? 1 : 0;
    for (let i = data.indexOf(10); i !== -1; i = data.indexOf(10, i + 1)) lines++;
    return lines;
  } catch {
    // The file can disappear between Git status and the read.
    return undefined;
  } finally {
    await file?.close();
  }
}

async function fingerprint(path) {
  try {
    return createHash('sha256').update(await readFile(path)).digest('hex');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    return 'unavailable';
  }
}

function folder(name) {
  return { name, children: new Map(), added: 0, removed: 0, skipped: 0 };
}

function insert(root, path, leaf) {
  const parts = path.split('/');
  leaf.name = parts.pop();
  let parent = root;
  const ancestors = [root];
  for (const part of parts) {
    const key = part + '/';
    if (!parent.children.has(key)) parent.children.set(key, folder(part));
    parent = parent.children.get(key);
    ancestors.push(parent);
  }
  parent.children.set(leaf.name, leaf);
  for (const dir of ancestors) {
    dir.added += leaf.added ?? 0;
    dir.removed += leaf.removed;
    if (leaf.added == null) dir.skipped++;
  }
}

async function review(repo, signal, target) {
  const base = repo.rootUri.fsPath;
  const root = folder(basename(base));
  const head = target?.base ?? repo.state.HEAD?.commit;
  // The two-argument diffBetweenWithStats uses three dots. Use a range
  // with an explicit left commit for both direct and merge-base comparisons.
  const range = target ? head + '..' + target.tip : head;
  const tracked = range ? await repo.diffBetweenWithStats2(range) : [];
  signal.throwIfAborted();
  const seen = new Set();
  for (const change of tracked) {
    const path = change.uri.fsPath;
    seen.add(path);
    insert(root, relative(base, path), {
      change, head, target, badge: status[change.status] ?? 'M',
      added: change.insertions, removed: change.deletions,
      ...(!target && change.status !== 6 ? { fingerprint: await fingerprint(path) } : {})
    });
  }
  if (target) return root;
  const budget = { files: 64, bytes: 2 * 1024 * 1024 };
  const state = repo.state;
  const pending = [...state.untrackedChanges, ...state.workingTreeChanges];
  if (!head) pending.push(...state.indexChanges);
  for (const change of pending) {
    const path = change.uri.fsPath;
    const badge = status[change.status];
    if (seen.has(path) || !(badge === 'U' || (!head && badge === 'A'))) continue;
    signal.throwIfAborted();
    seen.add(path);
    const added = await countNewFile(path, budget);
    insert(root, relative(base, path), { change, badge, added, removed: 0 });
  }
  return root;
}

module.exports = { review };
