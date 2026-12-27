A task is a piece of work with a done-when checklist. A claim holds a lease, and the lease fences the
writes of another session.

```bash
rattorney task create --project <id> --title "<title>" [--status backlog|open|ongoing|blocked] [--chain <name>] [--blocked-by <id1,id2>] \
  [--verify "<check>" ...] [--body "<md>" | --body-file <path> | --stdin] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>']
rattorney task ready [--project <id>] [--chain <name>]          # what can be worked on now
rattorney task list  [--project <id>] [--status <s1,s2>] [--chain <name>] [--all]   # omits audit-plans unless --chain or --all is passed
rattorney task show <id> [--md] [--diff --since <time>]
rattorney task history <id> [--md]

rattorney task claim <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>]
rattorney task renew <id> [--session <id>] [--lease-min <n>]
rattorney task verify <id> (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."]
rattorney task note <id> --text "<md>" [--kind handoff|problem|info]
rattorney task update <id> [--title "<title>"] [--body "<md>" | --body-file <path> | --stdin] \
  [--project <id>] [--chain <name> | --clear-chain] \
  [--blocked-by <id1,id2> | --clear-blocked-by] [--expect <old1,old2|none>] [--status backlog|open|ongoing|blocked] \
  [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--clear-wake-up]
rattorney task snooze <id> (--until <YYYY-MM-DD> | --clear)     # snooze or unsnooze a waiting task's wake-up trigger
rattorney task confirm-delivery <id> --reason "<what was repaired>" [--session <id>]   # a landed task whose post-landing step was repaired by hand
rattorney task close <id> [--resolution completed|dropped|declined|superseded] [--force]
rattorney task release <id> [--session <id>] [--force]
rattorney task export [--dir <out-dir>] [--status <...>]

rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]
```

A task id may be given as its short id (`t-` and six hex characters) wherever a full id is accepted.
