The offline cache is on (`store.offline_cache`). While the service cannot be reached, reads fall back
to the local snapshot and writes queue in the local outbox instead of blocking the work. When the
service is back:

```bash
rattorney sync [--dry-run] [--as-json]           # pull the board and replay the queued writes
rattorney conflict list [--as-json]               # the writes the board refused
rattorney conflict resolve --id <db/document> --keep board|client
```
