- **The checklist is the definition of done.** A task closed as `completed` may carry no check that is
  pending or failed; `--force` overrides that only when the developer says so.
- **Never mark a check `passed` that you did not run.** Leave it `pending` and say why in a `handoff`
  note.
- **The predecessors** (`--blocked-by`) name the whole set the task waits for. A predecessor that does
  not exist and a cycle are refused, so the graph stays acyclic. `--expect` names the set you saw, so a
  change never overwrites one that nobody looked at.
- **The status** (`open`, `ongoing`, `blocked`) is set with `task update`; a task is closed only with
  `task close`, which checks the checklist.
- **The history** keeps every earlier state; a note changes no state and adds no version.
