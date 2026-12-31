Commit approval tokens and the commit ledger live in the local SQLite database of this machine, so
the commit gate still **fails closed** against the local ledger and does not block on a remote
outage. If the local store cannot be opened, report the refusal to the developer and follow the
emergency procedure.
