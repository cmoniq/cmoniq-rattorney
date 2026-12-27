---
name: "manage-tasks"
description: "Find, create, claim, verify and close rattorney tasks: the queue of the work with a done-when checklist, leases and predecessors."
license: "Apache-2.0"
---

# The tasks

## The commands

A task is a piece of work with a done-when checklist. A claim holds a lease, and the lease fences the
writes of another session.

```bash
rattorney task create --project <id> --title "<title>" [--status backlog|open|ongoing|blocked] [--chain <name>] [--tags <t1,t2>] [--blocked-by <id1,id2>] \
  [--verify "<check>" ...] [--body "<md>" | --body-file <path> | --stdin] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>']
rattorney task ready [--project <id>] [--chain <name>] [--tags <t1,t2>]   # what can be worked on now
rattorney task list  [--project <id>] [--status <s1,s2>] [--chain <name>] [--tags <t1,t2>] [--all]   # omits audit-plans unless --chain or --all is passed
rattorney task show <id> [--md] [--diff --since <time>]
rattorney task history <id> [--md]

rattorney task claim <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>]
rattorney task renew <id> [--session <id>] [--lease-min <n>]
rattorney task verify <id> (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."]
rattorney task note <id> --text "<md>" [--kind handoff|problem|info]
rattorney task update <id> [--title "<title>"] [--body "<md>" | --body-file <path> | --stdin] \
  [--project <id>] [--chain <name> | --clear-chain] \
  [--tags <t1,t2> | --clear-tags | --add-tag <t> --remove-tag <t>] \
  [--blocked-by <id1,id2> | --clear-blocked-by] [--expect <old1,old2|none>] [--status backlog|open|ongoing|blocked] \
  [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--clear-wake-up]
rattorney task snooze <id> (--until <YYYY-MM-DD> | --clear)     # snooze or unsnooze a waiting task's wake-up trigger
rattorney task confirm-delivery <id> --reason "<what was repaired>" [--session <id>]   # a landed task whose post-landing step was repaired by hand
rattorney task close <id> [--resolution completed|dropped|declined|superseded] [--force]
rattorney task release <id> [--session <id>] [--force]
rattorney task export [--dir <out-dir>] [--status <...>]

rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]
```

A task id may be given as its short id (`t-` and six hex characters) wherever a full id is accepted. Tags use lowercase letters, digits, and internal `. _ : / -` separators (max 64 chars, e.g. `area:ui`), and multi-tag `--tags` filters match items carrying every listed tag (`AND`).

The commands take the session with `--session`; when omitted, `ide-adapter` resolves it from the
environment (`RATTORNEY_SESSION_ID`, `OPENCODE_SESSION_ID`, `CLAUDE_CODE_SESSION_ID`,
`ANTIGRAVITY_CONVERSATION_ID`, `CODEX_THREAD_ID`) or the current `session/<slug>` worktree branch,
and refuses with an instruction when none matches. Use one session id for the whole conversation.

## The rules

- **The checklist is the definition of done.** A task closed as `completed` may carry no check that is
  pending or failed; `--force` overrides that only when the developer says so.
- **Never mark a check `passed` that you did not run.** Leave it `pending` and say why in a `handoff`
  note.
- **The predecessors** (`--blocked-by`) name the whole set the task waits for. A predecessor that does
  not exist and a cycle are refused, so the graph stays acyclic. `--expect` names the set you saw, so a
  change never overwrites one that nobody looked at.
- **A landed task stopped at `activate`** - a post-landing step such as the mirror sync or the service
  refresh failed - closes only after the repair: repair the failed step by hand, check that
  `wotter status` shows every target current, then run
  `rattorney task confirm-delivery <id> --reason "<what was repaired>"` and `rattorney task close <id>`.
  `--force` does not close it, and the delivery record is never written by hand.
- **The status** (`backlog`, `open`, `blocked`) is set with `task update`; `ongoing` requires an active
  claim via `task claim` (creating or updating an unclaimed task to `ongoing` is refused), and a task is
  closed only with `task close`, which checks the checklist.
- **Wake-up triggers** (`--wake-after <YYYY-MM-DD>`, `--wake-cue '<json>'`) attach only to `backlog` or
  `blocked` tasks: use them for deferred intentions instead of storing future reminders inside memories.
  When both `after` and `cue` are set, both must match (`after` gates `cue`); date-only triggers surface
  only in sessions matching the task's project. Snooze with `rattorney task snooze <id> --until <YYYY-MM-DD>`,
  promote with `rattorney task update <id> --status open`, or drop with `rattorney task close <id> --resolution dropped`.
- **The history** keeps every earlier state; a note changes no state and adds no version.
- **A note that repeats the last note** of the task - the same kind and the same text - counts on
  that note instead of joining it: the note carries the count of the writings and the moment of
  the latest one. Write the handoff once and change it when it changes.

> [!NOTE]
>
> **Task management**: For multi-session work with a task, claim it, record every check with evidence, and never mark an unrun check passed.

> [!IMPORTANT]
>
> **The confirmation of a repaired delivery before the close**: A landed task stopped at activate closes after the repair: rattorney task confirm-delivery <id> --reason "<what was repaired>", then rattorney task close <id>.

## Requests and the claim

A request that the session records while it holds the claim of a task belongs to that task: the reading
inherits the task id and its requirements, and the record says that they were inherited. Name
`"taskId": null` in the request to opt out.

## Where the records live

The records live in the local database of this machine (`store.backend` is `local`). Nothing waits
for a network, and nothing is shared with another machine.
