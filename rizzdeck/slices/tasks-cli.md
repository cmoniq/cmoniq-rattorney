A task is a piece of work with a done-when checklist. A claim holds a lease, and the lease fences the
writes of another session.

```bash
rattorney task create --project <id> --title "<title>" [--status backlog|open|ongoing|blocked] [--chain <name>] [--tags <t1,t2>] [--blocked-by <id1,id2>] [--conflicts-with <id1,id2>] \
  [--verify "<check>" ...] [--body "<md>" | --body-file <path> | --stdin] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] \
  [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>]]
rattorney task ready [--project <id>] [--chain <name>] [--tags <t1,t2>] [--host <name>]   # what can be worked on now
rattorney task list  [--project <id>] [--status <s1,s2>] [--effective <e1,e2>] [--chain <name>] [--tags <t1,t2>] [--handoff-to agent|human] [--host <name>] [--all]   # omits audit-plans unless --chain or --all is passed
rattorney task show <id> [--session <id>] [--md] [--diff --since <time>]
rattorney task history <id> [--md]

rattorney task claim <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>] [--ignore-handoff] [--parallel]
rattorney task renew <id> [--session <id>] [--lease-min <n>]
rattorney task verify <id> (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."]
rattorney task note <id> --text "<md>" [--kind handoff|problem|info]
rattorney task update <id> [--title "<title>"] [--body "<md>" | --body-file <path> | --stdin] \
  [--project <id>] [--chain <name> | --clear-chain] \
  [--tags <t1,t2> | --clear-tags | --add-tag <t> --remove-tag <t>] \
  [--blocked-by <id1,id2> | --clear-blocked-by] [--conflicts-with <id1,id2> | --clear-conflicts-with] [--expect <old1,old2|none>] [--status backlog|open|ongoing|blocked] \
  [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--clear-wake-up] \
  [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] | --clear-handoff]
rattorney task snooze <id> (--until <YYYY-MM-DD> | --clear)     # snooze or unsnooze a waiting task's wake-up trigger
rattorney task confirm-delivery <id> --reason "<what was repaired>" [--session <id>]   # a landed task whose post-landing step was repaired by hand
rattorney task close <id> [--resolution completed|dropped|declined|superseded] [--force]
rattorney task handoff <id> --to agent|human --summary "<text>" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>] [--note "<md>"] [--status open|backlog|blocked] [--session <id>] [--force]
rattorney task release <id> [--session <id>] [--force] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] [--note "<md>"] [--status open|backlog|blocked]]
rattorney task export [--dir <out-dir>] [--status <...>]

rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]
```

A task id may be given as its short id (`t-` and six hex characters) wherever a full id is accepted. Tags use lowercase letters, digits, and internal `. _ : / -` separators (max 64 chars, e.g. `area:ui`), and multi-tag `--tags` filters match items carrying every listed tag (`AND`).
