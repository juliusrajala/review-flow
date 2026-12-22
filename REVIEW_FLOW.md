# Review Flow — implementation handoff

Goal: add a second, collapsible **Review Flow** view under Source Control. Keep **Review Changes** intact. The agent describes the implemented behavior, not a proposed plan. Git remains the source of truth. No background model calls or static analysis service.

`reviewFlow.js` contains proposed signatures only. Do not register the stubs.

## 1. Publish one report per checkout

Add `review_publish_flow` to `reviewServer.js` as a write tool. Publish all flows in one call. Example input (illustrative line numbers):

```json
{
  "base": null,
  "flows": [{
    "title": "Resolve a thread",
    "nodes": [{
      "symbol": "reviewServer.call", "file": "reviewServer.js", "line": 31,
      "change": "modified", "description": "Handle review_resolve",
      "children": [
        {"symbol": "store.resolve", "file": "store.js", "line": 78, "endLine": 84, "change": "added"}
      ]
    }]
  }]
}
```

Use the reviewed HEAD commit for `base`, or null before the first commit. Use a finite MCP schema compatible with Pi. Keep requests within the existing 16 KiB limit initially. Bound node count and nesting. Validate on the host. Reject absolute paths, traversal, URI schemes and invalid ranges. Never let a report select a checkout or write source files.

Add atomic save/load methods in `store.js`. Use a separate file such as `flow.snapshot` in the checkout's private store. The existing comment reader scans `*.json`. Keep the prior report on failure. Watch for atomic replacement, including the first publication after the view opens.

## 2. Render and navigate

```text
extension.activate()
  + registerFlowView()
    + load report + current checkout snapshot
    + buildFlowTree()
      + unmappedChanges()
    + click → openFlowNode()
    + comment action → flowContext() → existing thread store
```

- Contribute `local.reviewFlow` in `package.json`. Start with a native TreeView. Show flow titles, nested symbols, + / ~ / − markers and plain context. Show descriptions and locations on hover. Support clicks on parent calls as well as leaves.
- Extract the Git snapshot lifecycle from `extension.js` so either view works alone. Share one refresh per checkout. Keep webview icons out of the shared data. No polling.
- Validate paths against the host checkout, including symlinks. Check line bounds before navigating. Extend `multiDiff.js` to reveal a range. Removed lines use the original Git URI at the reviewed revision. Unchanged context opens the source. Never execute commands from report data.
- Flag stale reports when HEAD changes. Recheck anchors after edits at the same HEAD. Keep stale or missing targets visible with a warning instead of jumping to unrelated lines.
- **Unmapped Changes:** initially show files with no mapped node. Label this “Unmapped files” until line coverage exists. `review.js` provides totals, not hunks. For full coverage, compare Git hunk ranges against mapped ranges on each side. Include partial gaps, new files, deletions and unknown coverage. Do not trust agent counts.

## 3. Comment on a call or branch

Add a node action that starts a local thread at the node's range. Save the selected flow title and call path on the record in `comments.js`. Keep ordinary comments compatible. Verify that `review_list` and `review_show` preserve this context. Never insert comments into code.

## Verify and install

Run `node --test`. Test invalid reports, checkout isolation, repeated calls, stale lines, partial coverage and comment round trips. Test with only Review Flow visible, then both views. Publish twice in one session and check live updates, navigation and listener cleanup.

Follow the README's private helper installation steps. Include any new host imports such as `reviewFlow.js` in the copy to `~/.config/sesh/review-changes/`. Reload VS Code and start a fresh sepi session. No changes to sesh, its image or the bridge routes.
