---
name: "remember-information"
description: "Search and read the rattorney memories before the work, so the lessons of earlier sessions are not lost."
license: "Apache-2.0"
---

# Remember information

## Find a memory

Look for what earlier sessions learned **before** you start the work, and read the body of a memory
before you rely on it:

```bash
rattorney memory search "<text>" [--tags a,b] [--since <date>] [--until <date>] [--limit <n>] [--as-json]
rattorney memory list [--tags a,b] [--since <date>] [--until <date>] [--supersedes <id>] [--limit <n>] [--as-json]
rattorney memory show <id> [--as-json]      # the body, verbatim
```

A memory reflects what was true when it was written; a memory that another one supersedes is history.

## Export the memories

```bash
rattorney memory export --out <folder>      # the store as a folder of Markdown
```

## Where the records live

The records live in the local database of this machine (`store.backend` is `local`). Nothing waits
for a network, and nothing is shared with another machine.
