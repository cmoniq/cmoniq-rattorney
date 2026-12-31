The offline cache is on (`store.offline_cache`). Before latching offline, a failed remote call
confirms `/health` so transient blips do not flip the workstation into offline mode. While the
remote server genuinely cannot be reached, shared work-item reads (`tasks`, `incidents`, `memories`)
fall back to the local snapshot and writes queue in the local outbox instead of blocking the work;
session request contracts and the commit ledger always live in local SQLite. When the remote server
is back:

```bash
rattorney sync [--dry-run] [--as-json]           # pull the remote server and replay queued work-item writes
rattorney conflict list [--as-json]               # the writes the remote server refused
rattorney conflict resolve --id <db/document> --keep remote|local
```

The sync pulls only what changed since the last pull (the server's change feed, with the cursor of
every database in the snapshot); a server that does not know the feed is pulled in full.
