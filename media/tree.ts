'use strict';

type TreeAction = import('../src/contracts.ts').TreeAction;
type TreeRow = import('../src/contracts.ts').TreeRow;

type ViewState = { selected?: string; toggled?: string[] };
type Target = { root: string; base?: string; tip?: string };
type HostMessage = TreeAction | { roots: TreeRow[]; targets?: Target[]; error: boolean; showFolderIndicators: boolean } | { activeFile: string } | { type: 'collapseAll' };
interface VisibleRow {
  node: TreeRow;
  parent: VisibleRow | null;
  el: HTMLDivElement;
  expanded: boolean;
  index: number;
}

declare function acquireVsCodeApi(): {
  getState(): ViewState | undefined;
  setState(state: ViewState): void;
  postMessage(action: TreeAction): void;
};

const host = acquireVsCodeApi();
const tree = document.querySelector<HTMLElement>('#tree')!;
const message = document.querySelector<HTMLElement>('#message')!;
const state = host.getState() ?? {};
const toggled = new Set(state.toggled);
const statuses: Record<string, string> = { '': '', A: 'Added', M: 'Modified', U: 'Untracked', R: 'Renamed', D: 'Deleted' };
let selected = state.selected;
let rows: VisibleRow[] = [];
let roots: TreeRow[] = [];
let targets: Target[] = [];
let showFolderIndicators = false;

function updateIndicators(row: VisibleRow) {
  const { node, el, expanded } = row;
  const interacting = el.classList.contains('interacted');
  const folder = !!node.children;
  const counts = !folder || showFolderIndicators || !expanded || interacting;
  const repository = el.classList.contains('repository');
  el.classList.toggle('show-indicators', counts);
  el.classList.toggle('show-review', repository || !folder || interacting);
}

function updateAllIndicators() {
  for (const row of rows) updateIndicators(row);
}

function save() {
  host.setState({ selected, toggled: [...toggled] });
}

function span(className: string, text: string) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

function rowLabel(node: TreeRow, expanded: boolean, level: number) {
  const folder = !!node.children;
  const label = span(folder ? 'name folder-name' : 'name file-name', node.name);
  label.classList.toggle('folder-open', folder && expanded);
  const src = node.icons?.[expanded ? 1 : 0];
  if (src) {
    const icon = document.createElement('img');
    icon.alt = '';
    icon.addEventListener('error', () => {
      icon.remove();
      if (!folder) label.classList.add('no-icon');
    }, { once: true });
    icon.src = src;
    label.prepend(icon);
  } else if (!folder) {
    label.classList.add('no-icon');
  }
  label.style.setProperty('--depth', String(level - 1));
  return label;
}

function rowDescription(node: TreeRow) {
  const { name, added, removed, skipped, badge = '', threads } = node;
  return [name, statuses[badge], threads && threads + ' open threads', added && added + ' added', removed && removed + ' removed',
    skipped && skipped + ' not counted', added == null && 'Line count unavailable'].filter(Boolean).join(', ');
}

function countValue(className: string, value: string, visible: boolean) {
  const element = span(className, value);
  element.classList.toggle('has-value', visible);
  return element;
}

function appendCounts(node: TreeRow, el: HTMLDivElement, level: number) {
  const { children, added, removed, skipped, badge = '', threads } = node;
  const additions = countValue('count change-count added', added ? '+' + added : '', !!added);
  if (skipped || added == null) additions.append(span('count unknown', '?'));
  const label = rowLabel(node, el.classList.contains('expanded'), level);
  const threadCount = countValue('count threads', threads ? String(threads) : '', !!threads);
  const removedCount = countValue('count change-count removed', removed ? '−' + removed : '', !!removed);
  el.append(label, threadCount, additions, removedCount);
  if (children) {
    const action = document.createElement('button');
    action.className = 'review';
    action.title = level === 1 ? 'Review All' : 'Review Folder';
    action.setAttribute('aria-label', action.title + ': ' + node.name);
    action.textContent = '⇄';
    action.tabIndex = -1;
    el.append(action);
  } else {
    const status = span('count status-badge', badge);
    status.dataset.status = badge;
    el.append(status);
  }
}

function append(fragment: DocumentFragment, node: TreeRow, parent: VisibleRow | null, level: number) {
  const { id, children } = node;
  const el = document.createElement('div');
  const expanded = !!children && ((level === 1) !== toggled.has(id));
  const row: VisibleRow = { node, parent, el, expanded, index: rows.length };
  rows.push(row);
  el.dataset.index = String(row.index);
  el.className = children ? 'tree-row folder' : 'tree-row file';
  el.classList.toggle('expanded', expanded);
  el.classList.toggle('repository', level === 1);
  el.classList.add('count-row');
  el.classList.toggle('show-indicators', !children || showFolderIndicators || !expanded);
  el.classList.toggle('show-review', !children || level === 1);
  el.setAttribute('role', 'treeitem');
  el.setAttribute('aria-level', String(level));
  el.tabIndex = -1;
  if (children) el.setAttribute('aria-expanded', String(expanded));
  appendCounts(node, el, level);
  const detail = rowDescription(node);
  el.title = detail + (children ? ' · Shift+Enter to review' : ' · Shift+click to open separately');
  el.setAttribute('aria-label', detail);
  fragment.append(el);
  if (expanded) for (const child of children) append(fragment, child, row, level + 1);
}

function select(row: VisibleRow | null | undefined, focus: boolean) {
  if (!row) return;
  const previous = tree.querySelector<HTMLElement>('[tabindex="0"]');
  if (previous) {
    previous.tabIndex = -1;
    previous.setAttribute('aria-selected', 'false');
    previous.classList.remove('selected');
  }
  row.el.tabIndex = 0;
  row.el.setAttribute('aria-selected', 'true');
  row.el.classList.add('selected');
  selected = row.node.id;
  if (focus) row.el.focus();
  save();
}

function draw(focus = document.hasFocus() && tree.contains(document.activeElement)) {
  const fragment = document.createDocumentFragment();
  rows = [];
  for (const root of roots) append(fragment, root, null, 1);
  tree.replaceChildren(fragment);
  select(rows.find(row => row.node.id === selected) ?? rows[0], focus);
}

function activate(row: VisibleRow, secondary = false) {
  if (!row.node.children || secondary) {
    let root = row;
    while (root.parent) root = root.parent;
    const target = targets.find(item => item.root === root.node.id);
    return host.postMessage({ type: 'open', root: root.node.id, id: row.node.id, base: target?.base, tip: target?.tip,
      singleFile: secondary && !row.node.children });
  }
  if (!toggled.delete(row.node.id)) toggled.add(row.node.id);
  draw();
}

function eventRow(event: Event) {
  if (!(event.target instanceof Element)) return;
  const index = event.target.closest<HTMLElement>('[data-index]')?.dataset.index;
  return rows[Number(index)];
}

for (const name of ['pointerenter', 'pointerleave', 'focusin', 'focusout']) {
  tree.addEventListener(name, event => {
    const row = eventRow(event);
    if (!row) return;
    const active = name === 'pointerenter' || name === 'focusin';
    row.el.classList.toggle('interacted', active);
    updateIndicators(row);
  });
}

tree.addEventListener('click', event => {
  const row = eventRow(event);
  if (!row || !(event.target instanceof Element)) return;
  select(row, true);
  activate(row, (event as MouseEvent).shiftKey || !!event.target.closest('.review'));
});

function horizontal(row: VisibleRow, key: string) {
  if (key === 'ArrowLeft') {
    if (row.expanded) activate(row);
    else select(row.parent, true);
  } else if (row.expanded) {
    select(rows[row.index + 1], true);
  } else if (row.node.children) {
    activate(row);
  }
}

const destinations: Record<string, (row: VisibleRow) => VisibleRow | undefined> = {
  ArrowDown: row => rows[row.index + 1], ArrowUp: row => rows[row.index - 1],
  Home: () => rows[0], End: () => rows.at(-1)
};

tree.addEventListener('keydown', event => {
  const row = eventRow(event);
  if (!row || event.altKey || event.ctrlKey || event.metaKey) return;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') horizontal(row, event.key);
  else if (event.key === 'Enter' || event.key === ' ') activate(row, event.shiftKey);
  else {
    const destination = destinations[event.key];
    if (!destination) return;
    select(destination(row), true);
  }
  event.preventDefault();
});

function revealPath(id: string) {
  const root = roots.find(root => id.startsWith(root.id + '/'));
  if (!root) return false;
  toggled.delete(root.id);
  for (let i = root.id.length + 1; i < id.length; i++) {
    if (id[i] === '/') toggled.add(id.slice(0, i + 1));
  }
  selected = id;
  draw(false);
  return true;
}

function followFile(id: string) {
  let row = rows.find(row => row.node.id === id);
  if (!row && !revealPath(id)) return;
  row ??= rows.find(row => row.node.id === id);
  select(row, false);
  row?.el.scrollIntoView({ block: 'nearest' });
}

function receive(data: HostMessage) {
  if ('type' in data && data.type === 'collapseAll') {
    for (const root of roots) toggled.add(root.id);
    draw(false);
  } else if ('activeFile' in data && typeof data.activeFile === 'string') {
    followFile(data.activeFile);
  } else if ('roots' in data && Array.isArray(data.roots)) {
    roots = data.roots;
    if (data.targets) targets = data.targets;
    showFolderIndicators = data.showFolderIndicators === true;
    tree.classList.toggle('show-counts', showFolderIndicators);
    message.textContent = data.error ? 'Could not load all changes.' : roots.length ? '' : 'No changes.';
    draw();
  }
}

window.addEventListener('message', ({ data }) => receive(data));
host.postMessage({ type: 'ready' });
