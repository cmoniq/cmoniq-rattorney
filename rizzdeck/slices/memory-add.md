A memory is immutable: it keeps a lesson, a decision or a fact for the sessions that come after. Keep a
fact, not a plan - the next steps belong to a task.

```bash
rattorney memory add --title "<title>" (--body "<md>" | --body-file <path> | --stdin) \
  [--date YYYY-MM-DD] [--tags a,b] [--id <id>] [--supersedes <id1,id2>]
```

A memory that turns out wrong is not edited: write the new one with `--supersedes <old-id>`.
