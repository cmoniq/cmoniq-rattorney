- **The checklist is the definition of done.** A task closed as `completed` may carry no check that is
  pending or failed; `--force` overrides that only when the developer says so.
- **Never mark a check `passed` that you did not run.** Leave it `pending` and say why in a `handoff`
  note.
- **Claim before you work.** Opening an unclaimed `open` task (`get_task`, `task show <id> --session <id>`) reserves it for
  your session for 5 minutes; after that, another session or a worker can claim it. A request that names the task in
  `taskId` claims it for you.
- **Conflicting tasks** (`--conflicts-with`, `conflictsWith`) may be worked on in any order, but not at the same time. While
  one is `ongoing`, the other one is `waiting` (`conflicting-task`), and its claim is refused. Claim with `--parallel` /
  `parallel: true` only after the user has agreed to parallel work: both sessions then get a notice, and the session that
  lands second merges.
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
  closed only with `task close`, which checks the checklist. Reserve `blocked` for genuine impediments
  that need human action; park deferred ideas and future reminders in `backlog`. Every listing also
  derives a canonical `effectiveStatus` (`blocked`, `ongoing`, `open`, `waiting`, `backlog`, `closed`)
  and `holdReasons` so dependency-waiting, quota-waiting, deadlocked, vetoed, and stale-lease tasks
  are never confused with actionable `open` work (filter with `--effective`).
- **Wake-up triggers** (`--wake-after <YYYY-MM-DD>`, `--wake-cue '<json>'`) attach to `backlog` (preferred
  for deferred intentions and future reminders) or `blocked` tasks instead of storing future reminders inside memories.
  When both `after` and `cue` are set, both must match (`after` gates `cue`); date-only triggers surface
  only in sessions matching the task's project. Snooze with `rattorney task snooze <id> --until <YYYY-MM-DD>`,
  promote with `rattorney task update <id> --status open`, or drop with `rattorney task close <id> --resolution dropped`.
- **Structured handoffs** (`rattorney task handoff <id> --to agent|human --summary "<next step>" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>]`
  or `release_task` with `handoff`) pass unfinished active work cleanly to another session, another host, a later UTC time, or a human
  without leaving expired `ongoing` claims behind. Recording a handoff atomically saves `task.handoff`, appends a `handoff` note, and
  releases any active claim held by the caller. Future `after` classifies `open` tasks as `waiting` (`handoff-wait`), due `to: "human"`
  classifies as `blocked` (`human-handoff`), both stay out of ready listings and require `--ignore-handoff` / `ignoreHandoff` to claim,
  and claiming or closing clears the active `handoff` while keeping `notes[]` and version history; an approved decision that sets the
  status also clears a handoff to a human, because the decision is the answer.
- **The lease follows the work**: your prompts and tool calls renew the lease of your claimed task, so `task renew` is only needed
  for a longer lease. After a long pause, check that the task still names your session before you go on.
- **The history** keeps every earlier state; a note changes no state and adds no version.
- **A note that repeats the last note** of the task - the same kind and the same text - counts on
  that note instead of joining it: the note carries the count of the writings and the moment of
  the latest one. Write the handoff once and change it when it changes.
