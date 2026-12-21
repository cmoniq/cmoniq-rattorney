```bash
rattorney config show [--json]
rattorney config set <store.key> <value> [--json]       # one value of the store
rattorney config feature <name> <true|false> [--json]   # one feature on or off
rattorney config migrate [--apply] [--repo <dir>] [--json]
```

A feature that is off is refused by its command with the way to turn it on. Turn a feature on only
when the developer asks for it.
