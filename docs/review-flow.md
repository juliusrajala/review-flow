# Review Flow

## Publish one report per review target

Call `review_target` first. The server follows the active selection in VS Code without a restart.

- **Working Tree:** use the full `git rev-parse HEAD` value for `base`, or `null` before the first commit. Omit `tip`. Inspect the current files.
- **Branch or commit comparison:** copy both `base` and `tip` from the tool result into the report. The base is already the merge base for branch reviews. Run `git diff <base> <tip>` with these IDs. Read current lines from `git show <tip>:<path>`, not from the working tree. Read removed lines from the base. For a rename, report the new path. The extension resolves the old path from Git.

Use `review_publish_flow` to replace the selected report. Describe the implemented call order, not a plan. Example input (illustrative line numbers and commit):

```json
{
  "base": "0123456789abcdef0123456789abcdef01234567",
  "flows": [{
    "title": "Resolve a thread",
    "nodes": [{
      "symbol": "src/reviewServer.ts:call()", "file": "src/reviewServer.ts", "line": 75,
      "change": "modified", "description": "Handle review_resolve",
      "children": [
        {"symbol": "src/store.ts:resolve()", "file": "src/store.ts", "line": 191, "endLine": 199, "change": "modified"}
      ]
    }]
  }]
}
```

For a comparison, add `"tip": "<full reviewed commit ID>"` alongside `base`. The server rejects a mismatched comparison without replacing the previous report. Use checkout-relative paths. Include the same path in `symbol`. Start line numbers at 1. The optional `endLine` is inclusive. Use `added`, `modified`, `removed`, or `context` for `change`.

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

The native tree shows function names first. Hover for the purpose and full location. Both views share Git snapshots and the repository diff. Only a new report or a change to HEAD or Git error status requires a new call tree. Opening a call checks the working file or the relevant pinned Git revision. A stale report stays visible but disables navigation and comments. The **Review Flow** header shows **Refresh Flow** while any report is stale. It clears the stale report so an agent can publish a new one. It removes only the active `flow.snapshot`. The file watcher updates every open view. Comments and other review targets remain unchanged. A failed open or comment validation marks the affected call with a warning icon and **Invalid**. Its tooltip shows the error. A successful retry or a new report clears the warning.

Flow comments use the local thread store. Both `review_list` and `review_show` include the flow title and call path. The extension never inserts comments into code.

## Verify and install

Run `node --test`. Test invalid reports and symbols, checkout isolation, repeated calls, stale lines, document-symbol mismatches, and comment round trips. Test with only Review Flow visible, then both views. Publish twice in one session and check live updates, navigation and listener cleanup.

See the [installation instructions](../README.md) for VS Code and the optional MCP server.
