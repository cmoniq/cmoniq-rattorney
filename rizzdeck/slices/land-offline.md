While the remote or board is genuinely down, `rattorney land` refuses an unreachable remote instead
of falling back silently; pass `rattorney land --local` explicitly to land on the local base branch
and defer the push. The approval of a commit that rattorney made waits in the local outbox and
counts before the board holds it. Before a landed branch or worktree is removed,
`git cherry <base> <branch>` must print no `+` line; push only after `rattorney sync` has replayed
the queued writes.
