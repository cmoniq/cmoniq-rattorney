Land a finished branch from its worktree. **By default, cleanup removes the worktree and deletes
its branch.** Pass `--keep-worktree` to keep both. A session branch `session/<slug>` checked out at
`<primary>.<slug>` keeps both automatically. Use `--finish` to remove them when the session is done.

```bash
rattorney land --dry-run [--base <branch>] [--json]    # preview the landing
rattorney land [--base <branch>] [--remote <name>] [--local] [--request <id>] [--session <id>] [--keep-worktree | --finish] [--json]
```

The landing refuses the primary checkout, uncommitted work and merge commits. It saves the original
tip in a temporary backup ref, rebases onto the base and aborts the rebase on conflict. When a
remote is configured, it requires network access to push without force and fails loudly if the
remote cannot be reached — in a network-isolated sandbox, run it with network access instead of
falling back to `--local`. Pass `--local` explicitly only when landing offline onto the local
base branch. Successful cleanup records the landed tip in a landed ref and deletes the backup ref,
even with `--keep-worktree`.
