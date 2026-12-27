const { review } = require('./review');

function collect(node, files) {
  if (node.children) {
    // Both views must open the same ordered list to reuse the multi-diff tab.
    node.children = new Map([...node.children].sort(([, a], [, b]) =>
      Number(!!b.children) - Number(!!a.children) || a.name.localeCompare(b.name)));
    for (const child of node.children.values()) collect(child, files);
  } else if (node.change) {
    files.set(node.change.uri.fsPath, node);
  }
}

// Both views subscribe to these raw Git snapshots. Webview icons stay local.
function createSnapshots(git, load = review, targets) {
  const entries = new Map();
  const listeners = new Set();
  let disposed = false;

  function notify() {
    for (const listener of [...listeners]) listener(entries);
  }

  function watch(repo) {
    if (disposed || !listeners.size || repo.rootUri.scheme !== 'file') return;
    const path = repo.rootUri.fsPath;
    if (entries.has(path)) return;
    const controller = new AbortController();
    let timer, listener, current, requested = false, manual = false, started = false;
    const entry = { rootPath: path, root: undefined, files: undefined, error: undefined, head: null, dispose() {
      controller.abort();
      clearTimeout(timer);
      listener?.dispose();
    } };
    entries.set(path, entry);
    function schedule() {
      clearTimeout(timer);
      if (current) {
        refresh();
        return;
      }
      timer = setTimeout(() => refresh(), 300);
    }
    function refresh(force = false) {
      clearTimeout(timer);
      requested = true;
      manual ||= force;
      if (!started) return Promise.resolve();
      if (current) return current;
      current = (async () => {
        // Let current hold the drain promise before user code can fire events.
        await Promise.resolve();
        // One drain owns the scan. New events join it instead of starting
        // a competing scan. Every caller waits for the requested work.
        while (requested && !controller.signal.aborted) {
          requested = false;
          const status = manual && !entry.target;
          manual = false;
          try {
            if (status) {
              await repo.status();
              clearTimeout(timer);
            }
            if (controller.signal.aborted) return;
            const head = entry.target?.base ?? repo.state.HEAD?.commit ?? null;
            const root = await load(repo, controller.signal, entry.target);
            if (controller.signal.aborted) return;
            const files = new Map();
            collect(root, files);
            entry.root = root;
            entry.files = files;
            entry.head = head;
            entry.fingerprints = new Map([...files].map(([path, node]) => [path, node.fingerprint ?? null]));
            entry.error = false;
          } catch (error) {
            if (controller.signal.aborted) return;
            entry.root = undefined;
            entry.files = undefined;
            entry.error = true;
            console.error('Review Flow:', error);
          }
          if (controller.signal.aborted) return;
          notify();
        }
      })().finally(() => { current = undefined; });
      return current;
    }
    entry.refresh = () => refresh(true);
    function start(store) {
      if (controller.signal.aborted) return;
      entry.store = store;
      entry.target = store?.target;
      started = true;
      if (!entry.target) listener = repo.state.onDidChange(schedule);
      refresh();
    }
    if (!targets) start();
    else targets.get(path).then(start).catch(error => {
      if (controller.signal.aborted) return;
      entry.error = true;
      console.error('Review Flow:', error);
      notify();
    });
  }

  function close(repo) {
    if (repo.rootUri.scheme !== 'file') return;
    const path = repo.rootUri.fsPath;
    entries.get(path)?.dispose();
    entries.delete(path);
    notify();
  }

  function stop() {
    for (const entry of entries.values()) entry.dispose();
    entries.clear();
  }

  function subscribe(listener) {
    listeners.add(listener);
    if (listeners.size === 1) git.repositories.forEach(watch);
    listener(entries);
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (!listeners.size) stop();
    };
  }

  const selection = targets?.onChange(repo => {
    const path = repo.rootUri.fsPath;
    entries.get(path)?.dispose();
    entries.delete(path);
    watch(repo);
    notify();
  });
  const openings = git.onDidOpenRepository(repo => { if (listeners.size) watch(repo); });
  const closings = git.onDidCloseRepository(close);
  async function refresh() {
    await Promise.all([...entries.values()].map(entry => entry.refresh?.()));
  }

  return { entries, subscribe, refresh, dispose() {
    disposed = true;
    selection?.dispose();
    openings.dispose();
    closings.dispose();
    listeners.clear();
    stop();
  } };
}

module.exports = { createSnapshots, collect };
