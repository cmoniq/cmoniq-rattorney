A memory is an immutable record of **retrospective knowledge** for later sessions — never a work plan and never a standing action rule:

- **Kinds (`--kind`):** `decision` (choice + reason), `mechanism` (non-obvious system or platform behaviour), `preference` (working style or standard), `episode` (dated evidence of what happened).
- **Route elsewhere:** standing *"whenever X, always/never do Y"* rules belong in a gate/test, a `rizzstructions` conditional instruction, or `AGENTS.md`; concrete next steps or deferred work belong in a `rattorney` task.

```bash
rattorney memory add --title "<title>" (--body "<md>" | --body-file <path> | --stdin) \
  [--kind decision|mechanism|preference|episode] [--date YYYY-MM-DD] [--tags a,b] \
  [--id <id>] [--supersedes <id1,id2>]
```

A memory that turns out wrong is not edited: write the new one with `--supersedes <old-id>`. Tags on new memories follow the lowercase tag rule (`^[a-z0-9]+([._:/-][a-z0-9]+)*$`, max 64 chars, e.g. `area:ui`).
