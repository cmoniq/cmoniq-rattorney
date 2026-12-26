Move the local base branch of the primary checkout onto the base branch of the remote with
`rattorney primary realign` instead of resetting it. The realignment names the uncommitted work
of the primary checkout and refuses when it would lose it.

The realignment acts on the primary checkout alone: the checkout that holds the base branch, the
one `git worktree list` names first. A reset of the branch of a linked worktree is the work of
that worktree - the realignment does not touch it.
