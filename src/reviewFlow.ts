import { isAbsolute, win32 } from 'node:path';

interface FlowNode {
  symbol: string;
  file: string;
  line: number;
  endLine: number;
  change: typeof changes[number];
  description?: string;
  children?: FlowNode[];
}

export interface FlowReport {
  base: string | null;
  tip?: string;
  flows: { title: string; nodes: FlowNode[] }[];
}

export interface Call extends FlowNode {
  id: string;
  root: string;
  path: string[];
  flowTitle: string;
  base: string | null;
  tip?: string;
  stale: boolean;
  validationError?: string;
  children: Call[];
}

const limits = { flows: 32, nodes: 256, depth: 16 };
const changes = ['added', 'modified', 'removed', 'context'] as const;

function isLine(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 1000000;
}

function fields(value: unknown, allowed: string[], required: string[], label: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid ' + label + '.');
  const keys = Object.keys(value);
  const allowedKeys = new Set(allowed);
  const presentKeys = new Set(keys);
  if (keys.some(key => !allowedKeys.has(key)) || required.some(key => !presentKeys.has(key))) {
    throw Error('Invalid ' + label + ' fields.');
  }
}

function string(value: unknown, label: string, maximum: number, empty = false) {
  if (typeof value !== 'string' || value.length > maximum || (!empty && !value.trim()) || /[\u0000-\u001f]/.test(value)) {
    throw Error('Invalid ' + label + '.');
  }
  return value;
}

function filePath(input: unknown) {
  const value = string(input, 'file', 1024);
  if (isAbsolute(value) || win32.isAbsolute(value) || value.includes('\\') ||
      /^[a-z][a-z\d+.-]*:/i.test(value) || value.split('/').some(part => !part || part === '.' || part === '..')) {
    throw Error('Invalid flow file path.');
  }
  return value;
}

function functionName(symbol: string) {
  const match = /^([A-Za-z_$][\w$]*)\(\)$/.exec(symbol.slice(symbol.lastIndexOf(':') + 1));
  return match?.[1];
}

function node(value: unknown, depth: number, count: { value: number }): FlowNode {
  if (depth > limits.depth || ++count.value > limits.nodes) throw Error('Flow report is too large.');
  fields(value, ['symbol', 'file', 'line', 'endLine', 'change', 'description', 'children'],
    ['symbol', 'file', 'line', 'change'], 'flow node');
  const line = value.line;
  const endLine = value.endLine === undefined ? line : value.endLine;
  if (!isLine(line) || !isLine(endLine) || endLine < line) {
    throw Error('Invalid flow line range.');
  }
  const change = changes.find(item => item === value.change);
  if (!change) throw Error('Invalid flow change type.');
  const file = filePath(value.file);
  const symbol = string(value.symbol, 'symbol', 300);
  const name = functionName(symbol);
  if (!name || symbol !== file + ':' + name + '()') {
    throw Error('Use file.js:function() with the same file as the node.');
  }
  const result: FlowNode = { symbol, file, line, endLine, change };
  if (value.description !== undefined) result.description = string(value.description, 'description', 2000, true);
  if (value.children !== undefined) {
    if (!Array.isArray(value.children)) throw Error('Invalid flow children.');
    result.children = value.children.map(child => node(child, depth + 1, count));
  }
  return result;
}

// MCP: validate the entire report before replacing the previous one.
function validateReport(input: unknown): FlowReport {
  fields(input, ['base', 'tip', 'flows'], ['base', 'flows'], 'flow report');
  const base = input.base === null ? null : string(input.base, 'base', 128);
  if (!Array.isArray(input.flows) || input.flows.length > limits.flows) throw Error('Invalid flow list.');
  const count = { value: 0 };
  return {
    base,
    ...(input.tip === undefined ? {} : { tip: string(input.tip, 'tip', 64) }),
    flows: input.flows.map(flow => {
      fields(flow, ['title', 'nodes'], ['title', 'nodes'], 'flow');
      if (!Array.isArray(flow.nodes)) throw Error('Invalid flow nodes.');
      return { title: string(flow.title, 'title', 200), nodes: flow.nodes.map(item => node(item, 1, count)) };
    })
  };
}

// UI: match agent claims to the current Git snapshot, not the other way around.
interface FlowSnapshot {
  rootPath: string;
  head: string | null;
  target?: { tip: string } | null;
}

function buildFlowTree(report: FlowReport | null, snapshot: FlowSnapshot, contentStale = false) {
  const head = snapshot?.head ?? null;
  const baseStale = !!report && (contentStale || report.base !== head || report.tip !== snapshot.target?.tip);
  const calls = new Set<Call>();
  const prefix = snapshot.rootPath + ':' + (snapshot.target ? head + ':' + snapshot.target.tip + ':' : '');
  function convert(node: FlowNode, path: string[], occurrence: number[]): Call {
    const item: Call = { ...node, children: [], id: prefix + occurrence.join('.'), root: snapshot.rootPath, path: [...path, node.symbol],
      flowTitle: path[0], base: report?.base ?? null, tip: report?.tip, stale: baseStale };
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

function flowContext(node: Call) {
  const revised = node.tip ? 'revision' : 'working';
  const sides = {
    removed: 'original',
    context: node.tip ? 'revision' : 'source',
    added: revised,
    modified: revised
  } as const;
  return {
    title: node.flowTitle,
    callPath: node.path.slice(1).join(' → '),
    symbol: node.symbol,
    file: node.file,
    range: { start: node.line, end: node.endLine ?? node.line },
    side: sides[node.change]
  };
}

export { validateReport, buildFlowTree, functionName, flowContext };
