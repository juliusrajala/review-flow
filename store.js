const { createHash } = require('node:crypto');
const { watch } = require('node:fs');
const { mkdir, open, readFile, readdir, realpath, rename, rm } = require('node:fs/promises');
const { homedir } = require('node:os');
const { join, relative, isAbsolute } = require('node:path');

const threadId = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

function inside(root, file) {
  const path = relative(root, file);
  return path && path !== '..' && !path.startsWith('../') && !isAbsolute(path);
}

async function storeFor(checkout, base = join(homedir(), '.local/share/review-changes')) {
  const root = await realpath(checkout);
  const key = createHash('sha256').update(root).digest('hex');
  const dir = join(base, key);
  if (!isAbsolute(base) || inside(root, dir) || root === dir) throw Error('Review storage must be outside the checkout.');

  function validate(record) {
    if (typeof record.id !== 'string' || !threadId.test(record.id) || !record.file || isAbsolute(record.file) ||
        !inside(root, join(root, record.file))) throw Error('Invalid review record.');
    return record;
  }

  async function get(id) {
    if (typeof id !== 'string' || !threadId.test(id)) return;
    try {
      const record = validate(JSON.parse(await readFile(join(dir, id + '.json'), 'utf8')));
      if (record.id !== id) throw Error('Review ID mismatch.');
      return record;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async function list() {
    let names;
    try {
      names = await readdir(dir);
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw error;
    }
    const records = [];
    for (const name of names.filter(name => name.endsWith('.json'))) {
      const record = await get(name.slice(0, -5));
      if (record) records.push(record);
    }
    return records.sort((a, b) => a.created.localeCompare(b.created));
  }

  // Reserve the temporary file before reading. A reply and a resolution must
  // not replace one another with stale snapshots from separate processes.
  async function update(id, change) {
    const target = await realpath(dir);
    if (target === root || inside(root, target)) throw Error('Unsafe review directory.');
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

  async function save(record) {
    validate(record);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await update(record.id, current => {
      if (current?.resolved) throw Error('This review thread is already resolved.');
      return record;
    });
  }

  async function resolve(id) {
    const existing = await get(id);
    if (!existing) return false;
    if (existing.resolved) return true;
    await update(id, record => record.resolved ? record : { ...record, resolved: true });
    return true;
  }

  function onResolved(notify, report) {
    const watcher = watch(dir, { persistent: false }, (_, name) => {
      if (!name?.endsWith('.json')) return;
      get(name.slice(0, -5)).then(record => {
        if (record?.resolved) notify(record);
      }).catch(report);
    });
    watcher.on('error', report);
    return watcher;
  }

  return { list, get, save, resolve, onResolved };
}

module.exports = { storeFor };
