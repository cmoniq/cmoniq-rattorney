The offline cache is on (`store.offline_cache`). Before latching offline, a failed remote call
confirms `/health` so transient blips do not flip the workstation into offline mode. While the
board genuinely cannot be reached, shared work-item reads (`tasks`, `incidents`, `memories`) fall
back to the local snapshot and writes queue in the local outbox instead of blocking the work;
session request contracts and the commit ledger always live in local SQLite. When the board is back:

```bash
rattorney sync [--dry-run] [--as-json]           # pull the board and replay queued work-item writes
rattorney conflict list [--as-json]               # the writes the board refused
rattorney conflict resolve --id <db/document> --keep board|client
```

The sync pulls only what changed since the last pull (the board's change feed, with the cursor of
every database in the snapshot); a board that does not know the feed is pulled in full.
