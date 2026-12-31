While the remote server is down, session contracts and the commit ledger still live in the local
SQLite database of this machine, so `git commit` and `rattorney land` work normally whenever the
git remote is reachable. When the git remote itself is unreachable, `rattorney land` refuses cleanly
without advancing local `main`: keep commits on the session branch, branch dependent follow-up work
from it with `rattorney worktree create <next-branch> --from <current-branch>`, and run
`rattorney land` once back online so everything lands in one linear history. Run `rattorney sync`
once the remote server is back to replay queued work-item writes (`tasks`, `incidents`, `memories`).
