Commit approval tokens and the commit ledger live in the local SQLite database of this machine, so
approving, committing, and pushing continue normally while the remote server is down. Only shared
work items (`tasks`, `incidents`, `memories`) wait in the local outbox for `rattorney sync`.
