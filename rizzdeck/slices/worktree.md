Change files in a linked worktree of your own, never in the primary checkout:

```bash
rattorney worktree create <branch> [--path <dir>] [--from <ref>] [--session <id>] [--json]   # the branch, the worktree and its bootstrap
rattorney worktree bootstrap [path] [--json]                                # copy what the repository lists into a worktree
rattorney worktree list [--base <branch>] [--json]                         # the linked worktrees, their session and their work
rattorney worktree clean [--apply] [--untouched-age <seconds>] [--attention-age <seconds>] [--fail-on-attention] [--path <dir>] [--json] # remove landed, merged-in-base, untouched session, and empty taskybara worktrees (dry run without --apply); keep the worktree of a running session; report stale dirty/unlanded worktrees in needsAttention
```

The bootstrap copies the ignored files the repository lists in `.worktreeinclude` and the directories
`.rattorney/worktree.json` names, so a new worktree builds and tests like the primary checkout.

The list names every linked worktree with its path, its branch, the session that created it, whether it
holds uncommitted work and how many of its commits the base branch does not hold. Pass `--from <ref>`
to branch a new worktree from another session's unlanded branch (for example while offline) so
dependent commits stack cleanly in one linear history.

An existing clean, zero-ahead `session/*` worktree fast-forwards automatically onto `origin/main`
(or `main`) on turn start or reopen so resumed sessions do not edit stale files. Linked worktrees
also emit non-blocking advisories when a write overlaps committed-but-unlanded changes on a sibling
worktree or files changed on the base branch since branching.
