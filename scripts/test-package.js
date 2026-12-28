const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { JSDOM } = require('jsdom');

const root = join(__dirname, '..');
const manifest = require('../package.json');
const extension = require(join(root, manifest.main));
assert.equal(typeof extension.activate, 'function');
const [container] = manifest.contributes.viewsContainers.activitybar;
assert.match(container.id, /^[a-zA-Z0-9_-]+$/);
assert.deepEqual(manifest.contributes.views[container.id].map(view => view.id),
  ['local.reviewContext', 'local.reviewChanges', 'local.reviewFlow']);
assert(require.cache[join(root, 'out/src/contextView.js')], 'The compiled extension must load the Context view');

const script = readFileSync(join(root, 'out/media/tree.js'), 'utf8');
assert(!script.includes('Object.defineProperty(exports'));
assert(!script.includes('require('));

const dom = new JSDOM('<div id="message" class="status-message"></div><div id="tree" class="change-tree"></div>', {
  runScripts: 'outside-only'
});
const { window } = dom;
const sent = [];
window.HTMLElement.prototype.scrollIntoView = function () {};
window.acquireVsCodeApi = () => ({
  getState() {}, setState() {}, postMessage(message) { sent.push(message); }
});
window.eval(script);
assert.equal(sent.length, 1);
assert.equal(sent[0].type, 'ready');
window.dispatchEvent(new window.MessageEvent('message', { data: {
  roots: [{
    id: '/repo', name: 'repo', added: 1, removed: 0,
    children: [{ id: '/repo/a.ts', name: 'a.ts', added: 1, removed: 0, badge: 'M' }]
  }],
  targets: [], error: false, showFolderIndicators: false
} }));
const rows = [...window.document.querySelectorAll('[role="treeitem"]')];
assert.equal(rows.length, 2);
assert(rows[0].classList.contains('show-review'));
assert(!rows[0].classList.contains('show-indicators'));
assert(rows[1].classList.contains('show-indicators'));
window.close();
console.log('Compiled webview runs as a classic browser script.');
