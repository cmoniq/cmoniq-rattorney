---
name: "memorize-information"
description: "Keep a lesson, a decision or a fact as an immutable rattorney memory for the sessions that come after."
license: "Apache-2.0"
---

# Memorize information

## Keep a memory

A memory is immutable: it keeps a lesson, a decision or a fact for the sessions that come after. Keep a
fact, not a plan - the next steps belong to a task.

```bash
rattorney memory add --title "<title>" (--body "<md>" | --body-file <path> | --stdin) \
  [--date YYYY-MM-DD] [--tags a,b] [--id <id>] [--supersedes <id1,id2>]
```

A memory that turns out wrong is not edited: write the new one with `--supersedes <old-id>`.

> [!NOTE]
>
> **Memorization**: Search the memories before the work; keep a lesson as a memory - a fact, never a plan.

## Import a corpus

```bash
rattorney memory import --dir <folder> [--index <index.json>] [--dry-run]   # a Markdown corpus into the store
```

## Where the records live

The records live in the local database of this machine (`store.backend` is `local`). Nothing waits
for a network, and nothing is shared with another machine.
