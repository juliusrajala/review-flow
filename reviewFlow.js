// Design scaffold only. See REVIEW_FLOW.md. Not loaded by the extension or MCP.
// Keep the data functions independent of VS Code. Move UI functions into flowView.js.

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
 * @typedef {{base: string|null, flows: Flow[]}} FlowReport
 */

// MCP: validate the entire report before replacing the previous one.
function validateReport(input) {
  // Reject invalid paths, ranges, change types, unknown fields and excessive size/depth.
  throw new Error('TODO: return a normalized FlowReport');
}

async function publishFlow(store, input) {
  // Use only the checkout selected by the host. Never accept a store path.
  throw new Error('TODO: validate and save the complete report atomically');
}

// UI: match agent claims to the current Git snapshot, not the other way around.
function buildFlowTree(report, snapshot) {
  // Preserve order and repeated calls. Give each occurrence its own tree ID.
  throw new Error('TODO: return flow roots, stale nodes and unmapped changes');
}

function unmappedChanges(snapshot, nodes) {
  // Subtract mapped ranges on the correct side. Never count context as coverage.
  throw new Error('TODO: return uncovered ranges and files with unknown coverage');
}

async function openFlowNode(node, snapshot, git, vscode) {
  // Check the target again. Reveal the range without executing agent-supplied commands.
  throw new Error('TODO: open the working diff, original revision or unchanged source');
}

function flowContext(item) {
  // Include the parent chain so identical calls in two branches remain distinct.
  throw new Error('TODO: return title, call path, symbol, file, range and side');
}

function registerFlowView(context, vscode, snapshots, comments) {
  // Subscribe only while visible. Dispose listeners on hide, close and shutdown.
  throw new Error('TODO: register the Review Flow tree and its navigation/comment actions');
}

module.exports = { validateReport, publishFlow, buildFlowTree, unmappedChanges,
  openFlowNode, flowContext, registerFlowView };
