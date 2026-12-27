'use strict';

type TreeRow = import('../src/extension.ts').TreeRow;
type ViewState = { selected?: string; toggled?: string[] };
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
  postMessage(action: import('../src/extension.ts').TreeAction): void;
};

const host = acquireVsCodeApi();
const tree = document.querySelector<HTMLElement>('#tree')!;
const message = document.querySelector<HTMLElement>('#message')!;
const state = host.getState() ?? {};
const toggled = new Set(state.toggled);
const statuses = { '': '', A: 'Added', M: 'Modified', U: 'Untracked', R: 'Renamed', D: 'Deleted' };
let selected = state.selected;
let rows: VisibleRow[] = [];
let roots: TreeRow[] = [];
let targets: { root: string; base?: string; tip?: string }[] = [];

function save() {
  host.setState({ selected, toggled: [...toggled] });
}

function span(className: string, text: string) {
  const element = document.createElement('span');
  element.className = className;
  element.textContent = text;
  return element;
}

function append(fragment: DocumentFragment, node: TreeRow, parent: VisibleRow | null, level: number) {
  const { id, name, children, added, removed, skipped, badge = '' } = node;
  const el = document.createElement('div');
  const expanded = !!children && ((level === 1) !== toggled.has(id));
  const row = { node, parent, el, expanded, index: rows.length };
  rows.push(row);
  el.dataset.index = String(row.index);
  el.className = children ? 'folder' : 'file';
  el.setAttribute('role', 'treeitem');
  el.setAttribute('aria-level', String(level));
  el.tabIndex = -1;
  if (children) el.setAttribute('aria-expanded', String(expanded));
  const label = span('name', name);
  const src = node.icons?.[expanded ? 1 : 0];
  if (src) {
    const icon = document.createElement('img');
    icon.alt = '';
    icon.addEventListener('error', () => icon.remove(), { once: true });
    icon.src = src;
    label.prepend(icon);
  }
  label.style.setProperty('--depth', String(level - 1));
  const detail = [name, statuses[badge], node.threads && node.threads + ' open threads', added && added + ' added', removed && removed + ' removed',
    skipped && skipped + ' not counted', added == null && 'Line count unavailable'].filter(Boolean).join(', ');
  el.title = detail + (children ? ' · Shift+Enter to review' : ' · Shift+click to open separately');
  el.setAttribute('aria-label', detail);
  const threads = span('threads', node.threads ? String(node.threads) : '');
  const additions = span('added', added ? '+' + added : '');
  if (skipped || added == null) additions.append(span('unknown', '?'));
  el.append(label, threads, additions, span('removed', removed ? '−' + removed : ''));
  if (children) {
    const action = document.createElement('button');
    action.className = 'review';
    action.title = level === 1 ? 'Review All' : 'Review Folder';
    action.setAttribute('aria-label', action.title + ': ' + name);
    action.textContent = '⇄';
    action.tabIndex = -1;
    el.append(action);
  } else {
    el.append(span('badge ' + badge, badge));
  }
  fragment.append(el);
  if (expanded) for (const child of children) append(fragment, child, row, level + 1);
}

function select(row: VisibleRow | null | undefined, focus: boolean) {
  if (!row) return;
  const previous = tree.querySelector<HTMLElement>('[tabindex="0"]');
  if (previous) {
    previous.tabIndex = -1;
    previous.setAttribute('aria-selected', 'false');
  }
  row.el.tabIndex = 0;
  row.el.setAttribute('aria-selected', 'true');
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

tree.addEventListener('click', event => {
  if (!(event.target instanceof Element)) return;
  const row = rows[Number(event.target.closest<HTMLElement>('[data-index]')?.dataset.index)];
  if (!row) return;
  select(row, true);
  activate(row, event.shiftKey || !!event.target.closest('.review'));
});

tree.addEventListener('keydown', event => {
  const target = event.target as HTMLElement;
  const row = rows[Number(target.dataset.index)];
  if (!row || event.altKey || event.ctrlKey || event.metaKey) return;
  switch (event.key) {
    case 'ArrowDown': select(rows[row.index + 1], true); break;
    case 'ArrowUp': select(rows[row.index - 1], true); break;
    case 'Home': select(rows[0], true); break;
    case 'End': select(rows.at(-1), true); break;
    case 'ArrowLeft':
      if (row.expanded) activate(row);
      else select(row.parent, true);
      break;
    case 'ArrowRight':
      if (row.expanded) select(rows[row.index + 1], true);
      else if (row.node.children) activate(row);
      break;
    case 'Enter': case ' ': activate(row, event.shiftKey); break;
    default: return;
  }
  event.preventDefault();
});

function followFile(id: string) {
  let row = rows.find(row => row.node.id === id);
  if (!row) {
    // Repository rows start expanded. Child folders start collapsed.
    const root = roots.find(root => id.startsWith(root.id + '/'));
    if (!root) return;
    toggled.delete(root.id);
    for (let i = root.id.length + 1; i < id.length; i++) {
      if (id[i] === '/') toggled.add(id.slice(0, i + 1));
    }
    selected = id;
    draw(false);
    row = rows.find(row => row.node.id === id);
  } else {
    select(row, false);
  }
  row?.el.scrollIntoView({ block: 'nearest' });
}

window.addEventListener('message', ({ data }) => {
  if (data?.type === 'collapseAll') {
    for (const root of roots) toggled.add(root.id);
    draw(false);
    return;
  }
  if (typeof data?.activeFile === 'string') return followFile(data.activeFile);
  if (!Array.isArray(data?.roots)) return;
  roots = data.roots;
  if (data.targets) targets = data.targets;
  tree.classList.toggle('show-folder-indicators', data.showFolderIndicators === true);
  message.textContent = data.error ? 'Could not load all changes.' : roots.length ? '' : 'No changes.';
  draw();
});
host.postMessage({ type: 'ready' });
