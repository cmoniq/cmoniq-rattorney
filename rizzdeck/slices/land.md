Land a finished branch from its worktree. **By default, cleanup removes the worktree and deletes
its branch.** Pass `--keep-worktree` to keep both. A session branch `session/<slug>` checked out at
`.worktrees/<slug>` (or `<primary>.<slug>`) keeps both automatically. Use `--finish` to remove them
when the session is done.

```bash
rattorney land --dry-run [--base <branch>] [--json]    # preview the landing
rattorney land [--base <branch>] [--remote <name>] [--request <id>] [--session <id>] [--keep-worktree | --finish] [--json]
```

The landing refuses the primary checkout, uncommitted work and merge commits. Non-dry-run landings
acquire a repository-wide landing lock (`rattorney-land.lock`) so concurrent worktrees serialize
fetch, rebase, push, primary fast-forward, and in-lock `after` hooks into one linear history;
`after_unlocked` hooks and optional pipeline waiting run after the lock is released so concurrent
landings do not queue behind slow or network steps. It saves the
original tip in a temporary backup ref, rebases onto the base and aborts the rebase on conflict.
After resolving a conflict manually with `git rebase <upstream>`, re-running `rattorney land`
recovers ledger attribution from the approved backup ref and clears it cleanly on success. If the
repository declares `after_rebase` commands in `.rattorney/land.json`, they run after rebase and
before push only when the base commit actually moved (failing refuses the push while keeping the
backup ref). When a remote is configured, it requires network access to push without force and fails
loudly if the remote cannot be reached — in a network-isolated sandbox, run it with network access;
repositories with no configured remote land on the local base branch. Successful cleanup records the
landed tip in `refs/landed/<branch>/<stamp>` and deletes the backup ref, even with `--keep-worktree`.
After landing, a non-blocking warning lists any open or ongoing tasks referenced in landed commits
(`{t-xxxxxx}`) or still claimed by the landing session, together with the commands to verify or
close them. When at least one commit lands, the report also suggests recording a handover note and
starting a fresh session if more work remains.
