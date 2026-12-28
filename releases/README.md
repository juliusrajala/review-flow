# Review Flow releases

Each link points to a complete VS Code extension. Download the VSIX and run **Extensions: Install from VSIX…** in VS Code. To roll back, install an earlier version from this list and reload the window. See the [main README](../README.md) for requirements and optional MCP setup.

| Version | Changes |
| --- | --- |
| [0.3.0](review-flow-0.3.0.vsix) | Review GitHub PRs without switching branches. Use the Review sidebar for Context, Changes, and Flow. Read pinned diffs and files through MCP. |
| [0.2.0](review-flow-0.2.0.vsix) | Compare branches and commits without changing the working tree. Keep comments and reports per commit pair. Read the selected comparison with `review_target`. |
| [0.1.0](review-flow-0.1.0.vsix) | Continuous Git diffs, file and folder counts, inline comments, agent-published call trees, and a standalone MCP server. |

**Upgrading to 0.3.0:** Update the standalone MCP server and restart your client to discover all nine tools. Existing comments and reports need no migration. Before reverting to 0.2.0, select Working Tree. Older versions do not recognize GitHub PR targets.

**Upgrading from 0.1.0:** Update the standalone MCP server and restart the client. Working Tree comments and reports need no migration. Before reverting to 0.1.0, select Working Tree. The earlier version cannot display comparison reviews, but it does not delete them.

## Add a release

Keep each published VSIX unchanged. Use a new version even for a small fix.

1. Update `version` in `package.json`.
2. Run `pnpm install --frozen-lockfile`, `pnpm run qa`, and `pnpm run package` from the repository root.
3. Install the new VSIX from `dist/` in a clean VS Code profile. Check all three views, comments, and MCP discovery.
4. Copy only the tested file into `releases/` without overwriting an existing file. For example: `cp -n dist/review-flow-0.1.1.vsix releases/`.
5. Add a link and release notes at the top of the table. Mention any migration or rollback requirements. Update the download link in the main README.
6. Commit the source, documentation, and VSIX together. Tag that commit with the version, for example `v0.1.1`. If you publish a GitHub Release, attach the same VSIX rather than rebuilding it.
