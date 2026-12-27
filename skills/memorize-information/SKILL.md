---
name: "memorize-information"
description: "Keep a lesson, a decision or a fact as an immutable rattorney memory for the sessions that come after."
license: "Apache-2.0"
---

# Memorize information

## Keep a memory

A memory is an immutable record of **retrospective knowledge** for later sessions — never a work plan and never a standing action rule:

- **Kinds (`--kind`):** `decision` (choice + reason), `mechanism` (non-obvious system or platform behaviour), `preference` (working style or standard), `episode` (dated evidence of what happened).
- **Route elsewhere:** standing *"whenever X, always/never do Y"* rules belong in a gate/test, a `rizzstructions` conditional instruction, or `AGENTS.md`; concrete next steps or deferred work belong in a `rattorney` task.

```bash
rattorney memory add --title "<title>" (--body "<md>" | --body-file <path> | --stdin) \
  [--kind decision|mechanism|preference|episode] [--date YYYY-MM-DD] [--tags a,b] \
  [--id <id>] [--supersedes <id1,id2>]
```

A memory that turns out wrong is not edited: write the new one with `--supersedes <old-id>`. Tags on new memories follow the lowercase tag rule (`^[a-z0-9]+([._:/-][a-z0-9]+)*$`, max 64 chars, e.g. `area:ui`).

> [!NOTE]
>
> **Memorization**: Search memories before work; keep retrospective knowledge (decision, mechanism, preference, episode) in memory, standing rules in gates/rizzstructions/AGENTS.md, and plans in tasks.

## Import a corpus

```bash
rattorney memory import --dir <folder> [--index <index.json>] [--dry-run]   # a Markdown corpus into the store
```

## Where the records live

The records live in the local database of this machine (`store.backend` is `local`). Nothing waits
for a network, and nothing is shared with another machine.
