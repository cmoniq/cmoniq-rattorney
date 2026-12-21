While the board is down, `rattorney land` asks the remote itself: the remote answers, the landing is published
there; it does not answer, the landing stays on the local base branch and the push waits. The approval of a
commit that rattorney made waits in the local outbox and counts before the board holds it. Before a landed
branch or worktree is removed, `git cherry <base> <branch>` must print no `+` line; push only after
`rattorney sync` has replayed the queued writes.
