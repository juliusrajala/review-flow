const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { execFileSync } = require('node:child_process');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { dispatch } = require('../reviewServer');
const { storeFor } = require('../src/store.ts');

test('host stdio binds review tools to the checkout containing the session', async t => {
  const home = await mkdtemp(join(tmpdir(), 'review-host-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const root = join(home, 'checkout');
  const cwd = join(root, 'src');
  await mkdir(cwd, { recursive: true });
  const env = { HOME: home, PATH: process.env.PATH, GIT_CEILING_DIRECTORIES: home };
  execFileSync('git', ['init', '-q', root], { env });
  const store = await storeFor(root, join(home, '.local/share/review-changes'));
  const id = randomUUID();
  await store.save({ id, file: 'a.js', messages: ['Check this'] });
  const flow = { base: null, flows: [{ title: 'Run', nodes: [] }] };
  const rpc = (id, method, params) => ({ jsonrpc: '2.0', id, method, params });
  const call = (id, name, args) => rpc(id, 'tools/call', { name, arguments: args });
  function run(dir, requests, ...args) {
    const input = requests.map(request => JSON.stringify(request)).join('\n') + '\n';
    return execFileSync(process.execPath, [join(__dirname, '..', 'reviewServer.js'), ...args],
      { cwd: dir, env, input, encoding: 'utf8' }).trim().split('\n').map(line => JSON.parse(line));
  }
  const replies = run(cwd, [
    rpc(1, 'initialize'), rpc(undefined, 'notifications/initialized'), rpc(2, 'tools/list'),
    call(3, 'review_list'), call(4, 'review_show', { id }), call(5, 'review_resolve', { id }),
    call(6, 'review_publish_flow', flow), call(7, 'review_publish_flow', { padding: 'Å'.repeat(8192) })
  ]);
  assert.deepEqual(replies.map(r => r.id), [1, 2, 3, 4, 5, 6, 7]);
  assert.equal(replies[1].result.tools.length, 9);
  const data = i => JSON.parse(replies[i].result.content[0].text);
  assert.equal(data(2)[0].id, id);
  assert.equal(data(3).id, id);
  assert.equal(data(4).resolved, true);
  assert.equal(data(5).published.flows[0].title, 'Run');
  assert.equal(replies[6].error.code, -32600);
  assert.deepEqual(await store.loadFlow(), flow);
  assert.deepEqual(run(home, [rpc(1, 'tools/list')])[0].result.tools, []);
  const [configured] = run(home, [rpc(1, 'tools/list')], root);
  assert.deepEqual(configured.result.tools, replies[1].result.tools);
});

test('only the selected checkout exposes live unresolved threads', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'review-server-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  async function checkout(name) {
    const path = join(dir, name);
    await mkdir(path);
    return storeFor(path, join(dir, 'reviews'));
  }
  const store = await checkout('selected');
  const other = await checkout('other');
  const record = { id: randomUUID(), file: 'a.js', messages: ['Explain this'], context: { lines: ['example'] } };
  const foreign = { ...record, id: randomUUID() };
  await other.save(foreign);
  async function call(name, args) {
    const { result } = await dispatch(store, { method: 'tools/call', params: { name, arguments: args }, id: 1 });
    return result.isError ? null : JSON.parse(result.content[0].text);
  }
  const { result } = await dispatch(store, { method: 'tools/list', id: 1 });
  assert.deepEqual(result.tools.map(t => t.name), ['review_list', 'review_show', 'review_resolve', 'review_publish_flow', 'review_target', 'review_context', 'review_publish_context', 'review_changes', 'review_file']);
  assert.deepEqual(result.tools.map(t => t.annotations.readOnlyHint), [true, true, false, false, true, true, false, true, true]);
  assert.ok(JSON.stringify(result.tools[3].inputSchema).length < 2000);
  const flow = { base: null, flows: [{ title: 'Resolve', nodes: [{
    symbol: 'reviewServer.js:call()', file: 'reviewServer.js', line: 31, change: 'modified'
  }] }] };
  const published = await call('review_publish_flow', flow);
  assert.deepEqual(published.published.flows, [{ title: 'Resolve' }]);
  const parent = flow.flows[0].nodes[0];
  const nested = { ...parent, children: [{ ...parent, file: '../other.js' }] };
  assert.equal(await call('review_publish_flow', { ...flow, flows: [{ title: 'Invalid', nodes: [nested] }] }), null);
  assert.equal((await store.loadFlow()).flows[0].nodes[0].endLine, 31);
  assert.equal(await call('review_publish_flow', { ...flow, workspace: '../other' }), null);
  assert.equal((await store.loadFlow()).flows[0].title, 'Resolve');
  assert.deepEqual(await call('review_list'), []);
  await store.save(record);
  const [item] = await call('review_list');
  assert.equal(item.id, record.id);
  assert.equal(item.context, undefined);
  assert.deepEqual(await call('review_show', { id: item.id }), record);
  assert.equal(await call('review_show', { id: foreign.id }), null);
  assert.equal(await call('review_list', { workspace: '../other' }), null);
  assert.equal(await call('review_resolve', { id: foreign.id }), null);
  assert.equal(await call('review_resolve', { id: item.id.slice(0, 8) }), null);
  assert.equal(await call('review_resolve', { id: item.id, file: 'b' }), null);
  assert.equal(await call('review_resolve', { id: '../other' }), null);
  assert.deepEqual(await other.list(), [foreign]);
  assert.deepEqual(await store.list(), [record]);
  const latest = { ...record, messages: [...record.messages, 'New reply'] };
  await store.save(latest);
  await assert.rejects(store.save({ ...record, messages: [...record.messages, 'Stale reply'] }), /changed/);
  const resolved = { id: item.id, resolved: true };
  assert.deepEqual(await call('review_resolve', { id: item.id }), resolved);
  assert.deepEqual(await call('review_resolve', { id: item.id }), resolved);
  await assert.rejects(store.save(record), /already resolved/);
  assert.deepEqual(await store.list(), [{ ...latest, resolved: true }]);
  assert.deepEqual(await call('review_list'), []);
  assert.equal(await call('review_show', { id: item.id }), null);
});
