// Report validation and Git target checks. Native UI lives in flowView.js.

/**
 * @typedef {object} FlowNode
 * @property {string} symbol
 * @property {string} file Checkout-relative path.
 * @property {number} line First line, starting at 1.
 * @property {number} [endLine] Last line, inclusive. Defaults to line.
 * @property {'added'|'modified'|'removed'|'context'} change
 * @property {string} [description]
 * @property {FlowNode[]} [children] Calls in execution order.
 *
 * @typedef {{title: string, nodes: FlowNode[]}} Flow
 * @typedef {{base: string|null, tip?: string, flows: Flow[]}} FlowReport
 */

const { isAbsolute, win32 } = require('node:path');

const limits = { flows: 32, nodes: 256, depth: 16 };
const changes = new Set(['added', 'modified', 'removed', 'context']);

function fields(value, allowed, required, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid ' + label + '.');
  const keys = Object.keys(value);
  if (keys.some(key => !allowed.includes(key)) || required.some(key => !keys.includes(key))) {
    throw Error('Invalid ' + label + ' fields.');
  }
}

function string(value, label, maximum, empty = false) {
  if (typeof value !== 'string' || value.length > maximum || (!empty && !value.trim()) || /[\u0000-\u001f]/.test(value)) {
    throw Error('Invalid ' + label + '.');
  }
  return value;
}

function filePath(value) {
  string(value, 'file', 1024);
  if (isAbsolute(value) || win32.isAbsolute(value) || value.includes('\\') ||
      /^[a-z][a-z\d+.-]*:/i.test(value) || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw Error('Invalid flow file path.');
  }
  return value;
}

function functionName(symbol) {
  const match = /^([A-Za-z_$][\w$]*)\(\)$/.exec(symbol.slice(symbol.lastIndexOf(':') + 1));
  return match?.[1];
}

function node(value, depth, count) {
  if (depth > limits.depth || ++count.value > limits.nodes) throw Error('Flow report is too large.');
  fields(value, ['symbol', 'file', 'line', 'endLine', 'change', 'description', 'children'],
    ['symbol', 'file', 'line', 'change'], 'flow node');
  const line = value.line;
  const endLine = value.endLine === undefined ? line : value.endLine;
  if (!Number.isSafeInteger(line) || line < 1 || !Number.isSafeInteger(endLine) || endLine < line || endLine > 1000000) {
    throw Error('Invalid flow line range.');
  }
  if (!changes.has(value.change)) throw Error('Invalid flow change type.');
  const file = filePath(value.file);
  const symbol = string(value.symbol, 'symbol', 300);
  const name = functionName(symbol);
  if (!name || symbol !== file + ':' + name + '()') {
    throw Error('Use file.js:function() with the same file as the node.');
  }
  const result = { symbol, file, line, endLine, change: value.change };
  if (value.description !== undefined) result.description = string(value.description, 'description', 2000, true);
  if (value.children !== undefined) {
    if (!Array.isArray(value.children)) throw Error('Invalid flow children.');
    result.children = value.children.map(child => node(child, depth + 1, count));
  }
  return result;
}

// MCP: validate the entire report before replacing the previous one.
function validateReport(input) {
  fields(input, ['base', 'tip', 'flows'], ['base', 'flows'], 'flow report');
  if (input.base !== null) string(input.base, 'base', 128);
  if (!Array.isArray(input.flows) || input.flows.length > limits.flows) throw Error('Invalid flow list.');
  const count = { value: 0 };
  return {
    base: input.base,
    ...(input.tip === undefined ? {} : { tip: string(input.tip, 'tip', 64) }),
    flows: input.flows.map(flow => {
      fields(flow, ['title', 'nodes'], ['title', 'nodes'], 'flow');
      if (!Array.isArray(flow.nodes)) throw Error('Invalid flow nodes.');
      return { title: string(flow.title, 'title', 200), nodes: flow.nodes.map(item => node(item, 1, count)) };
    })
  };
}

// UI: match agent claims to the current Git snapshot, not the other way around.
function buildFlowTree(report, snapshot, contentStale = false) {
  const head = snapshot?.head ?? null;
  const baseStale = !!report && (contentStale || report.base !== head || report.tip !== snapshot.target?.tip);
  const calls = new Set();
  const prefix = snapshot.rootPath + ':' + (snapshot.target ? head + ':' + snapshot.target.tip + ':' : '');
  function convert(node, path, occurrence) {
    const item = { ...node, id: prefix + occurrence.join('.'), root: snapshot.rootPath, path: [...path, node.symbol],
      flowTitle: path[0], base: report.base, tip: report.tip, stale: baseStale };
    calls.add(item);
    item.children = (node.children ?? []).map((child, index) => convert(child, item.path, [...occurrence, index]));
    return item;
  }
  const flows = (report?.flows ?? []).map((flow, flowIndex) => ({
    id: prefix + flowIndex, root: snapshot.rootPath, title: flow.title, stale: baseStale,
    children: flow.nodes.map((node, nodeIndex) => convert(node, [flow.title], [flowIndex, nodeIndex]))
  }));
  return { flows, calls, stale: baseStale };
}

function flowContext(node) {
  return {
    title: node.flowTitle,
    callPath: node.path.slice(1).join(' → '),
    symbol: node.symbol,
    file: node.file,
    range: { start: node.line, end: node.endLine ?? node.line },
    side: node.change === 'removed' ? 'original' : node.tip ? 'revision' : node.change === 'context' ? 'source' : 'working'
  };
}

module.exports = { validateReport, buildFlowTree, functionName, flowContext };
