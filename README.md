# Review Changes

Open a trusted local Git checkout in a VS Code extension development window:

```sh
code --new-window --extensionDevelopmentPath="$HOME/Projects/vs-code/review-changes" /path/to/checkout
```

Open Source Control. Expand **Review Changes**. Compare the counts with `git diff --numstat HEAD`. The tree shows the net change since HEAD, not separate staged and unstaged totals. It also includes untracked files that VS Code reports. Select a modified or renamed file to open the native diff. New files open in the editor. Deleted files open at HEAD.

Use the arrow keys to navigate. Press Enter to open a file or toggle a folder. The tree remembers expanded folders. Counts use Git theme colors. File and folder icons come from the installed Catppuccin icon theme. Reload the window after changing the icon theme. A question mark indicates an incomplete count.

## Performance limits

- Use a webview with plain JavaScript and CSS. Render only expanded branches. Use the built-in Git extension for comparisons. No build step, polling, file watchers, or external dependencies.
- While visible, wait 300 ms after Git status events. Run one tracked comparison per repository per refresh. Do not start a second refresh while the first is running.
- Stop listening when hidden. Discard any result from a comparison already in progress. The Git API cannot cancel that comparison.
- Check at most 64 new files per repository per refresh. Read at most 256 KiB per file and 2 MiB in total. `?` indicates an unknown count. Folder totals exclude these files. The Git API reports zero line counts for tracked binary files.

Use the built-in Changes view for conflicts, staging, and commits. This extension does not replace Git status. Before the first commit it counts new files only.

Run `node --test` with Node 24. For manual checks, try a rename, a deletion, and a file with both staged and unstaged edits. Check that collapsing the view stops new comparisons in the Git output channel.
