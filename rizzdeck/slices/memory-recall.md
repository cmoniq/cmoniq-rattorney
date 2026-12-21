Look for what earlier sessions learned **before** you start the work, and read the body of a memory
before you rely on it:

```bash
rattorney memory search "<text>" [--tags a,b] [--since <date>] [--until <date>] [--limit <n>] [--as-json]
rattorney memory list [--tags a,b] [--since <date>] [--until <date>] [--supersedes <id>] [--limit <n>] [--as-json]
rattorney memory show <id> [--as-json]      # the body, verbatim
```

A memory reflects what was true when it was written; a memory that another one supersedes is history.
