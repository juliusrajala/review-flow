# Review Flow

## Publish one report per checkout

Use `review_publish_flow` to replace the entire report. Describe the implemented call order, not a plan. Example input (illustrative line numbers and commit):

```json
{
  "base": "0123456789abcdef0123456789abcdef01234567",
  "flows": [{
    "title": "Resolve a thread",
    "nodes": [{
      "symbol": "reviewServer.js:call()", "file": "reviewServer.js", "line": 58,
      "change": "modified", "description": "Handle review_resolve",
      "children": [
        {"symbol": "src/store.js:resolve()", "file": "src/store.js", "line": 101, "endLine": 107, "change": "modified"}
      ]
    }]
  }]
}
```

Use the full `git rev-parse HEAD` value for `base`, or `null` before the first commit. Use working-tree lines for current functions and lines from `base` for removed functions. Use checkout-relative paths. Include the same path in `symbol`. Start line numbers at 1. The optional `endLine` is inclusive. Use `added`, `modified`, `removed`, or `context` for `change`.

The function name must be a single identifier followed by `()`. Do not include a class prefix or arguments. Use `description` for the purpose shown on hover. Each child has the same fields as its parent. Keep repeated calls in execution order. The request limit is 16 KiB. The host checks all levels and limits each report to 32 flows, 256 calls, and 16 levels. On success, the tool returns the base and flow titles. Invalid reports do not replace the previous `flow.snapshot` in the checkout's private store.

## Render and navigate

```text
extension.activate()
  + registerFlowView()
    + load report + current checkout snapshot
    + buildFlowTree()
    + click → openFlowNode()
    + comment action → flowContext() → existing thread store
```

The native tree shows function names first. Hover for the purpose and full location. Both views share Git snapshots and the repository diff. Only a new report or a change to HEAD or Git error status requires a new call tree. Opening a call checks the current file or the original Git revision. A stale report stays visible but disables navigation and comments.

Flow comments use the local thread store. Both `review_list` and `review_show` include the flow title and call path. The extension never inserts comments into code.

## Verify and install

Run `node --test`. Test invalid reports and symbols, checkout isolation, repeated calls, stale lines, document-symbol mismatches, and comment round trips. Test with only Review Flow visible, then both views. Publish twice in one session and check live updates, navigation and listener cleanup.

See the [installation instructions](../README.md) for VS Code and the optional MCP server.
