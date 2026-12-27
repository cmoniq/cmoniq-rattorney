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
