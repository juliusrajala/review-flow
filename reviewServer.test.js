const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { reviewServer } = require('./reviewServer');
const { storeFor } = require('./store');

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
  const server = reviewServer(store, 'fixture');
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  function post(body, token = 'fixture', path = '/review') {
    return fetch('http://127.0.0.1:' + server.address().port + path, {
      method: 'POST', headers: { authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, ...body })
    });
  }
  async function call(name, args) {
    const response = await post({ method: 'tools/call', params: { name, arguments: args } });
    const { result } = await response.json();
    return result.isError ? null : JSON.parse(result.content[0].text);
  }
  assert.equal((await post({}, 'wrong')).status, 403);
  assert.equal((await post({}, 'fixture', '/review?workspace=other')).status, 404);
  const { result } = await (await post({ method: 'tools/list' })).json();
  assert.deepEqual(result.tools.map(t => t.name), ['review_list', 'review_show', 'review_resolve']);
  assert.deepEqual(result.tools.map(t => t.annotations.readOnlyHint), [true, true, false]);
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
  const resolved = { id: item.id, resolved: true };
  assert.deepEqual(await call('review_resolve', { id: item.id }), resolved);
  assert.deepEqual(await call('review_resolve', { id: item.id }), resolved);
  await assert.rejects(store.save(record), /already resolved/);
  assert.deepEqual(await store.list(), [{ ...record, resolved: true }]);
  assert.deepEqual(await call('review_list'), []);
  assert.equal(await call('review_show', { id: item.id }), null);
});
