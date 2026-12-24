# Git Graph for Orca

A faithful 1:1 port of the VS Code **Git Graph** extension for **Orca**, built natively on Orca Plugin Manifest v2 (`trusted-worker`, HTML sidebar panel, full-width `.gitgraph` and `.gitgraph-diff` custom editors, status bar shortcut, and command palette integration).

## Installation

Install directly from Orca's **Community Plugins** marketplace, or via the Orca CLI:

```bash
orca plugin install wxwxOk/orca-git-graph
```

## Features

- **Commit Graph & Table**:
  - 12-colour branch lane layout with `rounded` (smooth cubic Bezier) and `angular` styles, crossing shadow strokes, HEAD open circle, stash double-ring, and configurable uncommitted changes rendering.
  - Resizable columns (`Graph`, `Description`, `Date`, `Author`, `Commit`) with column-header right-click menu to show/hide columns and switch Commit Ordering (`date`, `author-date`, `topo`).
  - Combined local & remote branch pills, tag pills (annotated & lightweight), stash pills, 3 reference label alignment modes, merge/non-HEAD ancestor muting, inline Markdown, clickable URLs, and Issue Linking.
  - Vertex hover tooltip showing HEAD ancestry and every branch, tag, and stash containing that commit.
  - Automatically follows Orca workspace/project switching in the sidebar panel, plus one-click pop-out to a full-width `.gitgraph` editor tab.
- **Full Git Actions (Context Menus & Dialogs)**:
  - **Commits**: Add Tag, Create Branch, Checkout (detached HEAD), Cherry Pick, Revert, Drop, Merge, Rebase (non-interactive & interactive in Orca Terminal), Reset (`soft` / `mixed` / `hard`), Copy Hash / Subject.
  - **Local Branches**: Checkout, Rename, Delete (force & remote delete), Merge, Rebase, Push (multi-remote, upstream, normal / force-with-lease / force), Create Pull Request, Create Archive (`.zip` / `.tar`), Select/Unselect in Branches Dropdown, Copy Name.
  - **Remote Branches**: Checkout, Delete Remote Branch, Fetch into Local Branch, Merge, Pull, Create Pull Request, Create Archive, Select/Unselect in Branches Dropdown, Copy Name.
  - **Tags**: View Annotated Details, Delete (local & remote), Push (multi-remote), Create Archive, Copy Name.
  - **Stashes**: Apply, Create Branch from Stash, Pop, Drop, Copy Name / Hash.
  - **Uncommitted Changes**: Stash, Reset (`mixed` / `hard`), Clean Untracked Files, Open Source Control View.
- **Commit Details & Commit Comparison Views**:
  - Click any commit to inspect details; `Cmd/Ctrl + Click` a second commit (or Uncommitted Changes) to compare any two revisions.
  - Supports **Inline** (stretching graph lines cleanly across the details height) and **Docked to Bottom** layouts, resizable height and left/right divider.
  - Compact **File Tree** and **File List** views with `+additions / -deletions`, optional accessibility status badges, and persistent **Code Review** tracking (90-day TTL).
- **Dedicated Side-by-Side & Unified Diff / Revision Editor (`.gitgraph-diff`)**:
  - Opens in a full-width Orca editor tab with intra-line word diff highlighting, line numbers, revision viewer mode, and direct jump to working tree files.
- **Find Widget (`Cmd/Ctrl + F`) & Repository Settings Widget**:
  - Case-sensitive and RegExp commit search with inline match highlighting.
  - Manage per-repo settings, remotes (hide/show, add, edit, delete, fetch, prune), Git user details, Issue Linking, Pull Request Creation (GitHub, GitLab, Bitbucket, Custom), Custom Branch Glob Patterns, and config export.

## Development & Verification

```bash
orca plugin types . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
orca plugin inspect . --json
```

## License

MIT
