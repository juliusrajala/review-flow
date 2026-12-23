# Review Changes

Review a local Git checkout in VS Code. Browse changes by file, follow a call path across files, and leave comments without adding anything to the code. No pull request or hosted review service is required.

![Review Changes and Review Flow beside a continuous diff, with save() selected](docs/review.png)

## Install the extension

Use desktop VS Code 1.151 or later with Git and the built-in Git extension enabled. The extension runs in VS Code. You do not need npm, a separate Node.js installation, or an AI client to review files and leave comments.

1. Download [review-changes-0.1.0.vsix](releases/review-changes-0.1.0.vsix), or use the copy under `releases/` in your clone.
2. Open the Command Palette in VS Code (`⇧⌘P` on macOS, `Ctrl+Shift+P` on Linux).
3. Run **Extensions: Install from VSIX…** and select the file.
4. Open a trusted Git checkout with local changes. In **Source Control**, expand **Review Changes**.

On a managed device, check whether your organization permits local VSIX files. The package contains no native binaries. Installation has been tested on Linux, not on macOS.

## Review files

**Review Changes** compares staged and unstaged changes together against `HEAD`. It also includes untracked files reported by VS Code. Collapsed folders show totals. Expand a folder to see the counts on its children instead. The speech bubble counts open threads, not replies.

| Action | Mouse | Keyboard |
| --- | --- | --- |
| Open a file in the continuous diff | Click the file | Enter |
| Open just one file or diff | Shift+click | Shift+Enter |
| Expand or collapse a folder | Click the folder | Right or Left arrow |
| Review a folder or repository | Select ⇄ on its row | Shift+Enter |
| Move between rows | Click a row | Up or Down arrow |

The tree follows the active editor. Selecting a deletion puts it first in the diff. Reopen the review after adding files or changing the base commit. For staging, conflicts, and commits, use VS Code’s built-in **Changes** view.

## Leave local comments

Use the gutter **+** on the working side of a changed file. Press Enter to post or Shift+Enter for a new line. A posted thread collapses but stays open. Use the check mark to resolve it.

| VS Code setting | Default | Effect |
| --- | --- | --- |
| `reviewChanges.showFolderIndicators` | `false` | Also show totals on expanded folders and repositories. |
| `reviewChanges.submitOnEnter` | `true` | Turn off to use VS Code’s normal comment submission shortcut. |

**Privacy:** Comments, code excerpts and flow reports are plain text under `~/.local/share/review-changes/`, keyed by the checkout’s real path. Excerpts can include unsaved edits. Branches in one checkout share reviews. Resolved threads stay on disk. A comment saves its original line numbers, not a moving code reference.

## Follow a call path

**Review Flow** shows call trees published by an agent. It does not generate them or trace program execution. Expand a flow and click a call or press Enter. Changed calls open in the same continuous diff. Removed calls open at the reviewed commit. Context calls open in the source file.

- `+` means added, `~` modified, and `−` removed. Unmarked calls provide context.
- Hover for the purpose, path, and lines. Use the comment icon to include the flow title and call path in a working-tree comment.
- If `HEAD` changes, ask the agent to publish a new report. When available, VS Code document symbols also help check the reported function and range.

## Connect an agent (optional)

The standalone MCP server needs Git and Node.js 24. It uses standard input and output, not a network port. No `npm install` is required. Keep this repository in a trusted location, separate from the code you review.

Add the following to your client's MCP configuration. Replace the example path with the absolute path to this clone. Some clients use `servers` instead of `mcpServers`.

```json
{
  "mcpServers": {
    "review": {
      "command": "node",
      "args": ["/Users/you/Tools/review-changes/reviewServer.js"]
    }
  }
}
```

The server selects the Git checkout containing its starting directory. If the client starts elsewhere, add the **checkout under review** as a second argument:

```json
"args": ["/Users/you/Tools/review-changes/reviewServer.js", "/Users/you/Projects/my-app"]
```

Restart the server after changing checkouts. Only connect a client approved to read the code. Your client may send comments and excerpts to a model provider.

| Tool | Purpose |
| --- | --- |
| `review_list` | List open threads without code excerpts. Call again for new comments. |
| `review_show` | Read a thread and its saved excerpt by full ID. |
| `review_resolve` | Resolve one thread by full ID. |
| `review_publish_flow` | Replace all call trees for this checkout. See the [report format and example](docs/review-flow.md). |

Try asking: “Publish a Review Flow for my current Git changes. Show the main call paths in execution order.”

For read-only access from a terminal, run `node /path/to/review-changes/cli.js list` in the reviewed checkout. Use `show ID_PREFIX` instead of `list` to inspect one thread. Check the current file before acting on an excerpt.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Missing views | Check workspace trust, the built-in Git extension, and the Source Control views menu. |
| No MCP tools | Start the server inside a Git checkout or supply its path. If your GUI cannot find Node, use the absolute path from `command -v node`. |
| Empty Review Flow | Publish a report for the same checkout that VS Code has open. Publishing replaces the previous report. |
| Continuous diff unavailable | Use Shift+click. The continuous editor relies on an internal VS Code command. |
| `?` instead of a count | The file was unreadable, binary, a symlink, or over the read budget. Unknown counts are excluded from totals. |

## Develop and package

Run from the repository root with Git and Node.js 24:

```sh
node --test
npm run package
```

Tests use disposable data. Packaging downloads a pinned version of `@vscode/vsce` with npm and writes the VSIX to `releases/`. Install the VSIX on the target machine without running the build there.

- `src/` contains the extension, Git snapshots, navigation, and shared storage. `media/` contains the file tree UI.
- `reviewServer.js` and `cli.js` are the standalone entry points. `tests/` contains the Node test suite.
- Both views share one Git comparison per checkout per refresh. Git events wait 300 ms to merge bursts. Comparisons stop when both views are hidden. There is no polling.
- Each refresh checks up to 64 new files per checkout, at most 256 KiB each and 2 MiB total. Before the first commit, the extension counts new files only.
