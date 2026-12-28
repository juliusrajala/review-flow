const { test } = require('node:test');
const assert = require('node:assert/strict');
const { JSDOM } = require('jsdom');

function loadTree(savedState) {
  const dom = new JSDOM('<div id="message"></div><div id="tree"></div>', { url: 'https://review.test/' });
  const { window } = dom;
  const sent = [];
  const states = [];
  const host = {
    getState: () => savedState,
    setState: state => states.push(state),
    postMessage: message => sent.push(message)
  };
  window.HTMLElement.prototype.scrollIntoView = function () { this.scrolled = true; };
  Object.assign(globalThis, {
    window,
    document: window.document,
    Element: window.Element,
    acquireVsCodeApi: () => host
  });
  const path = require.resolve('../media/tree.ts');
  delete require.cache[path];
  require(path);
  const receive = data => window.dispatchEvent(new window.MessageEvent('message', { data }));
  const key = (key, options = {}) => {
    const row = window.document.querySelector('[tabindex="0"]');
    row.dispatchEvent(new window.KeyboardEvent('keydown', { key, bubbles: true, ...options }));
  };
  return {
    window,
    document: window.document,
    sent,
    states,
    receive,
    key,
    click: selector => window.document.querySelector(selector).dispatchEvent(
      new window.MouseEvent('click', { bubbles: true })),
    rows: () => [...window.document.querySelectorAll('[role="treeitem"]')],
    close: () => {
      window.close();
      delete globalThis.window;
      delete globalThis.document;
      delete globalThis.Element;
      delete globalThis.acquireVsCodeApi;
    }
  };
}

const roots = [{
  id: '/repo', name: 'repo', added: 3, removed: 1, removedCount: 1,
  children: [{
    id: '/repo/src/', name: 'src', added: 2, removed: 0,
    children: [{ id: '/repo/src/a.ts', name: 'a.ts', added: 2, removed: 0, badge: 'M', threads: 2 }]
  }]
}];
const targets = [{ root: '/repo', base: 'a'.repeat(40), tip: 'b'.repeat(40) }];

function showChanges(view, extra = {}) {
  view.receive({ roots, targets, showFolderIndicators: false, ...extra });
}

test('webview renders changes and posts ready', t => {
  const view = loadTree();
  t.after(() => view.close());
  assert.deepEqual(view.sent, [{ type: 'ready' }]);
  showChanges(view);
  assert.equal(view.rows().length, 2);
  assert.equal(view.rows()[0].getAttribute('aria-expanded'), 'true');
  assert.equal(view.rows()[1].getAttribute('aria-expanded'), 'false');
  assert.equal(view.rows()[0].tabIndex, 0);
  assert(view.rows()[0].classList.contains('show-review'));
  assert(!view.rows()[0].classList.contains('show-indicators'));
  assert(view.rows()[1].classList.contains('show-indicators'));
  assert.equal(view.document.querySelector('.review').getAttribute('aria-label'), 'Review All: repo');
  assert.deepEqual(view.states.at(-1), { selected: '/repo', toggled: [] });
});

test('webview opens folders, files, and comparison targets', t => {
  const view = loadTree();
  t.after(() => view.close());
  showChanges(view);
  view.click('.repository .review');
  assert.equal(view.sent.at(-1).id, '/repo');
  assert.equal(view.sent.at(-1).type, 'open');
  assert.equal(view.sent.at(-1).root, '/repo');
  assert.equal(view.sent.at(-1).tip, targets[0].tip);
  assert.equal(view.sent.at(-1).singleFile, false);
  view.click('[title="Review Folder"]');
  assert.deepEqual(view.sent.at(-1), { type: 'open', ...targets[0], id: '/repo/src/', singleFile: false });
  view.key('ArrowRight');
  view.key('ArrowDown');
  view.key('Enter', { shiftKey: true });
  assert.equal(view.sent.at(-1).id, '/repo/src/a.ts');
  assert.equal(view.sent.at(-1).singleFile, true);
});

test('webview supports keyboard selection and expansion', t => {
  const view = loadTree();
  t.after(() => view.close());
  showChanges(view);
  view.key('End');
  assert.equal(view.rows()[1].getAttribute('aria-selected'), 'true');
  view.key('ArrowRight');
  assert.equal(view.rows().length, 3);
  view.key('ArrowDown');
  assert.equal(view.rows()[2].getAttribute('aria-selected'), 'true');
  view.key('ArrowLeft');
  assert.equal(view.rows()[1].getAttribute('aria-selected'), 'true');
  view.key('ArrowLeft');
  assert.equal(view.rows().length, 2);
  view.key('Home');
  assert.equal(view.rows()[0].getAttribute('aria-selected'), 'true');
  view.key('ArrowUp');
  view.key('ArrowDown');
  assert.equal(view.rows()[1].getAttribute('aria-selected'), 'true');
  view.key(' ', { shiftKey: true });
  assert.equal(view.sent.at(-1).id, '/repo/src/');
  view.key('x');
  view.key('ArrowDown', { altKey: true });
  view.key('ArrowDown', { ctrlKey: true });
  view.key('ArrowDown', { metaKey: true });
  assert.equal(view.rows()[1].getAttribute('aria-selected'), 'true');
});

test('webview follows active files and restores saved state', t => {
  const view = loadTree({ selected: '/repo/src/a.ts', toggled: [] });
  t.after(() => view.close());
  showChanges(view);
  assert.equal(view.rows().length, 2);
  view.receive({ activeFile: '/repo/src/a.ts' });
  assert.equal(view.rows().length, 3);
  assert(view.rows()[2].classList.contains('show-indicators'));
  assert.equal(view.rows()[2].getAttribute('aria-selected'), 'true');
  assert.equal(view.rows()[2].scrolled, true);
  view.receive({ activeFile: '/repo/src/a.ts' });
  assert.equal(view.rows()[2].getAttribute('aria-selected'), 'true');
  view.receive({ activeFile: '/elsewhere/a.ts' });
  assert.equal(view.rows().length, 3);
});

test('webview handles display messages and empty results', t => {
  const view = loadTree();
  t.after(() => view.close());
  showChanges(view, { showFolderIndicators: true, error: true });
  assert(view.document.querySelector('#tree').classList.contains('show-counts'));
  assert(view.rows().every(row => row.classList.contains('show-indicators')));
  assert.equal(view.document.querySelector('#message').textContent, 'Could not load all changes.');
  view.receive({ type: 'collapseAll' });
  assert.equal(view.rows().length, 1);
  assert(view.rows()[0].classList.contains('show-indicators'));
  view.receive({ activeFile: 4 });
  view.receive({ roots: null });
  view.receive({ roots: [], error: false });
  assert.equal(view.document.querySelector('#message').textContent, 'No changes.');
  assert.equal(view.rows().length, 0);
});

test('webview renders counts, icons, and missing line totals', t => {
  const view = loadTree();
  t.after(() => view.close());
  view.receive({ roots: [{
    id: '/repo', name: 'repo', added: null, removed: 0, skipped: 2, badge: 'U',
    icons: ['one.svg', 'two.svg'], children: [{ id: '/repo/new.ts', name: 'new.ts', added: null, removed: 0 }]
  }] });
  assert.equal(view.rows().length, 2);
  assert.equal(view.document.querySelector('img').getAttribute('src'), 'two.svg');
  assert.equal(view.document.querySelector('.unknown').textContent, '?');
  assert.match(view.rows()[0].title, /Line count unavailable/);
  assert.match(view.rows()[1].title, /Shift\+click/);
  view.document.querySelector('img').dispatchEvent(new view.window.Event('error'));
  assert.equal(view.document.querySelector('img'), null);
  view.document.querySelector('.file').dispatchEvent(new view.window.MouseEvent('click', { bubbles: true }));
  assert.equal(view.sent.at(-1).id, '/repo/new.ts');
});
