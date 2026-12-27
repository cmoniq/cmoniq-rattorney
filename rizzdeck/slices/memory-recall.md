Look for what earlier sessions learned **before** you start the work, and read the body of a memory
before you rely on it:

```bash
rattorney memory search "<text>" [--kind decision|mechanism|preference|episode] [--tags a,b] [--since <date>] [--until <date>] [--include-superseded] [--limit <n>] [--as-json]
rattorney memory list [--kind decision|mechanism|preference|episode] [--tags a,b] [--since <date>] [--until <date>] [--supersedes <id>] [--include-superseded] [--limit <n>] [--as-json]
rattorney memory show <id> [--as-json]      # the body, verbatim
```

Superseded memories are omitted from `search` and `list` by default; pass `--include-superseded` (or `includeSuperseded: true` in MCP) to inspect replaced history.
