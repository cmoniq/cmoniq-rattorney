# The work of the attorney

Beside the request contract and the commit gate, the attorney keeps the work of the
sessions in the same store: the tasks that are being done, the incidents that were found,
and the memories that a later session should not have to find again. Every worktree and
every agent session reads and writes the same records - there is no second copy in a
branch and no Markdown file that goes stale.

The rules of the work live in the engine (`src/core/work-engine.ts`), not in a command and
not in a tool. A rule that lives in one interface only is a rule the other interfaces do
not have, so the command line, the MCP tools and the OpenCode tools refuse alike.

## The tasks

A task is a piece of work with a checklist. It names the project it belongs to, the
requirements that govern it, the tasks that have to be closed before it is worked (its
predecessors), and the session that holds it right now.

| Field | What it holds |
|---|---|
| `id` | `task:<moment>-<slug>` — the moment of the creation in UTC to the millisecond (`2026-12-08T22-41-07-118Z`); stable for the life of the task, and `task create` refuses an id that exists |
| `title`, `body` | the headline and the Markdown of the task |
| `status` | `backlog`, `open`, `ongoing`, `blocked`, `resolved`, `dropped`, `declined`, `superseded` |
| `project` | the reqcoon project the task belongs to - exactly one |
| `requirements` | the `prqs`, `ucs` and `srqs` that govern the task |
| `chain` | the optional label that groups the tasks of one effort |
| `tags` | optional lowercase grouping tags (`^[a-z0-9]+([._:/-][a-z0-9]+)*$`, max 64 chars, e.g. `area:ui`); multi-tag listing filters use `AND` semantics |
| `blockedBy` | the predecessors that must be `resolved` before the task becomes ready |
| `conflictsWith` | the conflicting tasks: they may be worked on in any order, but at the same time only after the user has agreed |
| `claim` | the session that holds the task, its worktree, its branch, the lease and the attempt token |
| `reservation` | the session that has opened the unclaimed task, and the end of the 5 minutes in which only that session can claim it |
| `taskFocus` | the ordered focus steps of the task: `label`, the optional `profile` and `abilities`, the `resolvedAbilities` of the step, its `status` (`pending`, `active`, `completed`, `skipped`), and the `evidence` or `skipReason` of a step that ended |
| `wakeUp` | optional wake-up trigger on a `backlog` or `blocked` task: UTC calendar date `after` (`YYYY-MM-DD`), deterministic `cue` (`paths`, `commands`, `keywords`, `projects`), and optional `snoozedUntil` (`YYYY-MM-DD`) |
| `handoff` | optional structured handoff on an unfinished task: next actor (`to`: `agent` or `human`), compact next step (`summary`, `<= 240` chars), optional target `host` (`<= 64` chars, whitespace-free), optional UTC `after` (`YYYY-MM-DD` or timezone-qualified ISO-8601), plus engine-set `at` and optional `fromSession` (`SRQ-RAT-210`, `SRQ-RAT-211`) |
| `verification` | the checklist: `check`, `status` (`pending`, `passed`, `failed`, `skipped`), optional `comment` |
| `notes` | the notes: `at`, `kind` (`handoff`, `problem`, `info`), `text`, and the optional `count` and `lastRepeatAt` of a note that was written more than once |
| `versions` | the earlier versions of the task, in the order of the changes |
| `commits`, `requestIds` | the commits and the requests that belong to the task |

A task is **ready** when it is `open` (or `ongoing` with a lease that has run out), holds
no live lease and no reservation, is not held by a future `handoff.after` or
`handoff.to === "human"`, every predecessor is `resolved`, and, while it is still `open`, no
conflicting task is `ongoing`. A landed task without a batch mark whose checks are all
`passed` or `skipped` is not ready: it only waits for its `task close`. `rattorney task ready` lists the queue of the ready work
(with optional `--host <name>` keeping tasks without `handoff.host` or matching that host).

### The commands of a task

```bash
rattorney task create   --project <id> --title "<title>" [--status backlog|open|ongoing|blocked] [--chain <name>] [--tags <t1,t2>] [--blocked-by <id1,id2>] [--conflicts-with <id1,id2>] [--verify "<check>" ...] [--body "<md>" | --body-file <path> | --stdin] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>]]
rattorney task list     [--project <id>] [--status <s1,s2>] [--effective <e1,e2>] [--chain <name>] [--tags <t1,t2>] [--handoff-to agent|human] [--host <name>]    (compact summaries)
rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]  (the maintenance pass of the idle projects; a dry run without --create)
rattorney task ready    [--project <id>] [--chain <name>] [--tags <t1,t2>] [--host <name>]       (the unblocked ready queue)
rattorney task show     <id> [--session <id>] [--md] [--diff --since <time>]                     (the full record / the Markdown / only what changed after a time)
rattorney task history  <id> [--md]                                             (the earlier versions, in the order of the changes)
rattorney task claim    <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>] [--ignore-handoff] [--parallel]
rattorney task renew    <id> [--session <id>] [--lease-min <n>]
rattorney task release  <id> [--session <id>] [--force] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] [--note "<md>"] [--status open|backlog|blocked]]
rattorney task handoff  <id> --to agent|human --summary "<text>" [--host <name>] [--after <YYYY-MM-DD|ISO-TZ>] [--note "<md>"] [--status open|backlog|blocked] [--session <id>] [--force]
rattorney task update   <id> [--project <id>] [--chain <name> | --clear-chain] [--tags <t1,t2> | --clear-tags | --add-tag <t> --remove-tag <t>] [--blocked-by <id1,id2> | --clear-blocked-by] [--conflicts-with <id1,id2> | --clear-conflicts-with] [--expect <old1,old2|none>] [--status backlog|open|ongoing|blocked] [--wake-after <YYYY-MM-DD>] [--wake-cue '<json>'] [--clear-wake-up] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] | --clear-handoff]
rattorney task snooze   <id> (--until <YYYY-MM-DD> | --clear)                    (snooze or unsnooze a waiting task's wake-up trigger)
rattorney task verify   <id> (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."]
rattorney task focus-step <id> --action conclude|skip [--step <1-based>] [--evidence "<what was observed>"] [--reason "<why it was skipped>"]
rattorney task note     <id> --text "<md>" [--kind handoff|problem|info]
rattorney task confirm-delivery <id> --reason "<what was repaired>" [--session <id>]  (the post-landing steps of a landed task were repaired by hand)
rattorney task edit     <id>                                                   ($EDITOR on the Markdown body)
rattorney task close    <id> [--resolution completed|dropped|declined|superseded] [--force]
rattorney task export   [--dir <out-dir>] [--status <...>]
```

### How a task is updated

`rattorney task update` is the command that moves a task: another project, another chain,
another status, other predecessors. Each flag names one field, and a field that is not
named stays as it is.

| Flag | What it changes |
|---|---|
| `--project <id>` | the project of the task - exactly one, an empty project is refused |
| `--chain <name>` / `--clear-chain` | the chain of the task - the flag and the clear-flag at once are refused |
| `--tags <t1,t2>` / `--clear-tags` / `--add-tag <t>` / `--remove-tag <t>` | replaces, clears, or incrementally adds/removes item tags (full replace cannot be combined with `--add-tag`/`--remove-tag`) |
| `--status backlog\|open\|ongoing\|blocked` | the state the task is worked through - terminal statuses (`resolved`, `dropped`, `declined`, `superseded`) are refused here |
| `--blocked-by <id1,id2>` | the **whole set** of the predecessors, not a step of a sequence |
| `--clear-blocked-by` | empties that set |
| `--conflicts-with <id1,id2>` / `--clear-conflicts-with` | sets or empties the **whole set** of the conflicting tasks, on both sides of the relation |
| `--expect <old1,old2\|none>` | the set of the predecessors the caller saw before it decided on the change |

The predecessors are a set: `--blocked-by` replaces what the task waited for, and
`--clear-blocked-by` empties it. A predecessor that does not exist is refused, because a
task that waits for a task that is not there would never become ready; a cycle in the
graph is refused, because the graph of the tasks has to stay acyclic.

**`--expect` is the comparison.** The caller names the predecessors it saw, and the write
is refused when the task carries another set since - another session changed them in the
meantime. A change therefore never overwrites a change that nobody looked at. `none` is
the set of a task that waits for nothing, and `--expect` without a change of the
predecessors is a usage error. The comparison is made by the engine against the stored
task, so it is exact against the state the write is based on; the order of the names does
not matter.

These are the writes the update refuses:

| Refusal | What it says |
|---|---|
| the task does not exist | `Task <id> does not exist.` |
| the task is claimed by another session | `Task <id> is claimed by session <claim.sessionId>; a write from <session> is fenced.` |
| the write carries a stale attempt | `Task <id> is claimed with attempt <n>; the write carries the stale attempt <m>.` |
| the predecessors have moved on | `The predecessors of <id> are <set> - the change expected <set>.` |
| the project is empty | `Task <id> keeps its project: the new project is empty.` |
| the chain is empty | `Task <id> keeps its chain: an empty chain is refused - pass null to clear it.` |
| a predecessor does not exist | `The predecessor <id> does not exist.` |
| the graph would close a cycle | `The dependency cycle <a -> b -> a> would close.` |
| the status is terminal (`resolved`, `dropped`, `declined`, `superseded`) | `Task <id> is closed through closeTask - it checks the verification checklist.` |
| the status is `ongoing` without an active claim | `Task <id> cannot be set to "ongoing" without an active claim — call claim_task / rattorney task claim <id> instead.` |

Two things are not patched by the update: the **claim** (it moves through `task claim` and
`task release`) and the **checklist** (it moves through `task verify`). Both carry a rule
that a patch of the task would not have.

The same rules hold in the tools: the MCP tool `update_task` and the OpenCode tool
`update_task` refuse the same writes, for the same reasons. Their arguments are read once
(`src/adapters/task-update-argument.ts`), and the write itself is one function that all
three interfaces call.

### Wake-up triggers

A `backlog` or `blocked` task may carry an optional `wakeUp` wake-up trigger so deferred
follow-ups surface at the right date or session context instead of turning stale inside
retrospective memories (`SRQ-RAT-196`, `SRQ-RAT-197`):

```bash
rattorney task create --project rattorney --title "Revisit request grouping" --status backlog \
  --wake-after 2027-01-02 --wake-cue '{"keywords":["grouping"]}'
rattorney task snooze <id> --until 2027-01-15
rattorney task snooze <id> --clear
rattorney task update <id> --clear-wake-up
```

- **Allowed statuses:** attaching or modifying `wakeUp` is refused unless the task's resulting
  status is `backlog` or `blocked`. Promoting a task to `open` (or closing it) succeeds without
  error and immediately removes it from active wake-up surfacing.
- **`AND` semantics:** when both `after` (`YYYY-MM-DD`) and `cue` (`paths`, `commands`, `keywords`,
  or `projects`) are set, `after` acts as an earliest-date gate before `cue` can match.
- **Project-scoped date-only surfacing:** a task with `after` and no `cue` surfaces only in
  sessions whose active project handbook matches `task.project`.
- **Synced snoozing & fail-open publication:** `rattorney task snooze <id> --until <YYYY-MM-DD>`
  (or `wakeUp.snoozedUntil` in `update_task`) stores snooze state directly on the task record so it
  replicates across machines. Mutations touching a wake-up trigger (and opportunistic contract
  publication refreshes) push a compact machine-wide `deferred-wakeups` snapshot (no bodies or
  notes) to `rizzstructions` fail-open (`SRQ-RIZ-084`).

### Structured handoffs

An unfinished task (`backlog`, `open`, `ongoing`, `blocked`) may carry an optional structured
`handoff` record (`SRQ-RAT-210`, `SRQ-RAT-211`) orthogonal to stored `TaskStatus` so active work
can move cleanly across sessions, hosts, sub-day UTC wait windows, or agent-to-human handovers
without leaving expired `ongoing` claims behind:

```bash
rattorney task handoff <id> --to agent --host workstation-b --after 2026-12-29T22:22:18Z \
  --summary "Verify 24h check history on build-host and close." --note "Detailed verification steps..."
rattorney task list --handoff-to human
rattorney task ready --host workstation-b
rattorney task claim <id> --ignore-handoff
rattorney task update <id> --clear-handoff
```

- **Fields & strict validation:** `to` (`agent` or `human`), `summary` (trimmed, non-empty,
  `<= 240` chars), optional `host` (trimmed, non-empty, whitespace-free, `<= 64` chars,
  case-preserving), optional `after` (`YYYY-MM-DD` UTC calendar date interpreted as `00:00:00.000Z`,
  or timezone-qualified ISO-8601 timestamp with `Z` or `±HH:MM`; timezone-less timestamps are
  refused), plus engine-set `at` and optional `fromSession`. Unknown keys and terminal targets are
  refused across every interface.
- **Atomic handoff-on-release:** `rattorney task handoff <id>`, MCP `release_task` with `handoff`,
  and `POST /supervise/tasks/:id/release` with `handoff` atomically save `task.handoff`, append a
  `handoff` note (using `--note`/`note` or falling back to `summary`, repeat-folded per
  `SRQ-RAT-189`), release any active claim held by the caller (deactivating active focus steps per
  `SRQ-RAT-182` and moving `ongoing` to `open` unless `--status backlog|blocked` is given), and
  record the transition in task version history (`SRQ-RAT-135`).
- **Classification, readiness, and claim gating:** On `open` tasks, a future `handoff.after`
  classifies as `effectiveStatus: "waiting"` with `holdReasons` carrying `"handoff-wait"` (plus
  `"human-handoff"` when `to === "human"`), and a due `to: "human"` handoff classifies as
  `effectiveStatus: "blocked"` with `"human-handoff"`. Both are excluded from ready-task listings
  and refused on `claim` unless `--ignore-handoff` / `ignoreHandoff: true` is passed. A due
  `to: "agent"` handoff classifies as `open` and is claimable without override (host affinity filters
  listings via `--host` rather than hard-blocking cross-host claims). Claiming or closing a task
  clears the active `handoff` field while preserving `notes[]` and version history. An approved decision
  that sets the status of the task clears a `to: "human"` handoff as well: the decision is the answer.

### The reservation

A session reads a task before it claims it. Without a reservation, an automatic worker can claim
the task in the meantime, and both build the same thing. So opening an `open` task that nobody has
claimed **reserves** it: `get_task` and `rattorney task show <id> --session <id>` hold the task for
that session for 5 minutes (`SRQ-RAT-220`).

- While the reservation runs, the claim of another session is refused, and `task ready`,
  `list_ready_tasks`, and `GET /supervise/tasks?ready=1` omit the task for other sessions and
  anonymous callers while still offering it to the reserving session when it names `--session` /
  `session`. The refusal names the end of the reservation.
- Opening the task again does not move the end. The claim of the session replaces the reservation.
- The reservation changes neither the status nor the history of the task, and it holds back no other
  task of the project. Local structured logs record `rattorney.reservation.ready_omitted` (once per
  rival ready-list query) and `rattorney.reservation.ended` (`claimed_by_holder`, `expired_unused`,
  or `met_by_other`) outside task documents and versions.
- A call without a session reserves nothing, and neither does a store that is offline. The answer
  says why the task is not reserved.

The answer also says that the claim comes before the work (`claimHint`). The answer to an update of
such a task says it too (`SRQ-RAT-221`).

**A reading claims the task that it names.** When a request carries the `taskId` of an `open` task
that nobody has claimed, rattorney claims the task for the session and says how to give it back
(`SRQ-RAT-222`). When the claim is not possible, the request is recorded all the same, and the answer
gives the reason. A request with `taskId: null` claims nothing.

### Conflicting tasks

Two tasks can change the same files although neither has to wait for the other. `conflictsWith`
records this: either task may come first, but not both at once.

```bash
rattorney task update <id> --conflicts-with <id1,id2>   # the whole set, as with --blocked-by
rattorney task update <id> --clear-conflicts-with
rattorney task claim <id> --parallel                    # only after the user has agreed
```

- **Both tasks list the relation** (`SRQ-RAT-223`). A change on one task is written on the other tasks
  too. A task that does not exist and the task itself are refused. When the entry does not reach one
  of the other tasks, the answer names that task. One entry is enough for the rules below.
- **One of the two waits.** While a task is `ongoing`, a conflicting `open` task has the
  `effectiveStatus` `waiting` with the hold reason `conflicting-task`. `task ready` does not offer it,
  and its claim is refused (`SRQ-RAT-224`), also for the session that works on the `ongoing` task. The
  refusal names the `ongoing` task and its session. A lease that has run out does not end this:
  release or close the `ongoing` task.
- **The user decides about parallel work.** `--parallel` (`parallel: true` in `claim_task`) claims the
  task in spite of the conflict. It overrules nothing else, and the claim over HTTP does not take it,
  so an automatic worker always waits.
- **Both sessions are told** which task and which session work beside them, and who merges: the
  session that lands second. When a worker ends one of the two tasks with a pull request, the session
  of the other task merges (`SRQ-RAT-225`). The claiming session reads this in the answer to its claim
  (`parallelNotice`), the other session at its next prompt or file change.

rattorney does not look for conflicts itself: it knows only the relations that somebody has recorded.
And when two sessions claim two conflicting tasks in the same moment, both claims can succeed, because
each one is checked before the other one is saved.

### The claim

`rattorney task claim <id>` takes the task for the session: it writes the session, the
worktree, the branch, the moment of the claim and the lease (30 minutes by default,
`--lease-min` sets another). When `--session` is omitted, lease commands (`claim`, `renew`,
and non-`--force` `release`) resolve the active session via `ide-adapter` (environment or
session worktree) and refuse loudly instead of falling back to `"cli"`. When `--worktree` or
`--branch` is omitted and the claiming session owns a linked session worktree, `claim` fills
them in automatically. A claim also carries an **attempt token** - the number that
counts the claims of the task - and that token fences the writes of a holder that has
been replaced. Creating a task directly as `ongoing` or patching an unclaimed task to
`ongoing` via `updateTask` / `task update` is refused: use `claim_task` / `task claim`.

While the claim lives, every write of another session is refused (the fence), and a
`task ready` does not offer the task. The claim is refused while the task waits for
predecessors that are not closed or while the task has status `backlog`, `blocked`, or a
terminal status: a `backlog` or `blocked` task must be moved to `open` before a session can
claim it (`SRQ-RAT-011`). `rattorney task renew <id> [--session <id>] [--lease-min <n>]`
extends a live claim held by the same session without bumping its attempt token or modifying
the task focus: the lease then ends one lease length after the renewal - the length that the
claim or the latest renewal named, else 30 minutes. A renewal never shortens a lease, and it refuses closed, expired, unclaimed, or foreign-session claims. A `--lease-min`
that is not a positive number of minutes is refused by `task claim` and by `task renew`
alike. `rattorney task release`
gives the task back and sets the status back to `open` when it was `ongoing`.

A session that works does not need `task renew`: with the session hooks installed, a prompt or a
tool call renews the lease as soon as less than half of it is left (`SRQ-RAT-215`). A lease that ran
out during a pause returns with the next action of the session, unless another session has claimed
the task in the meantime. While the remote server is down no lease is renewed.

### The checklist and the close

Every task carries a checklist of the things that have to be true before it is closed.
One check is addressed by its 1-based index or by its exact text:

```bash
rattorney task verify <id> --index 1 --status passed --comment "the log line"
```

`rattorney task close <id>` closes the task. A close as `completed` is refused while a
check is still `pending` or `failed`; `--force` closes it anyway, and the record keeps the
truth of what was left open. The resolution is one of `completed` (sets `resolved`),
`dropped`, `declined` or `superseded`.

A task that a runner landed but whose post-landing steps failed waits at the delivery step
`activate`, and `--force` does not close it: the close needs the delivery at `close`. After the
failed steps are repaired by hand, `rattorney task confirm-delivery <id> --reason "<what was
repaired>"` moves the delivery to `close` and keeps the reason as a note. It needs no lease, and it
is refused for a task that has not landed, without a reason, while another session holds a live
lease, or when the landed commit is not on the local `main`. The close then checks the landed commit
and the checks as usual.

Delivery checkpoints written by runners (`rattorney task delivery`) may carry an optional non-empty
`host` naming the worker host that owns host-bound stages (`implement`, `verify`, `land`,
`activate`); `rattorney` validates and retains `delivery` across lease release and reclaim and
surfaces it on compact `rattorney task ready` summaries so multi-machine runners hold another host's
local worktrees without claiming them (`SRQ-RAT-185`).

### The notes of a task

A note is what a session leaves behind: a `handoff` of the context, a `problem` that was hit,
or plain `info`. A note that repeats the last note of the task - the same kind and the same
text - counts on that note instead of joining it: the note keeps the moment of its first
writing and gains the `count` of the writings and the `lastRepeatAt` of the latest one. A
run that writes the same handoff a hundred times therefore leaves one note behind. The count
is shown wherever the task is shown: `rattorney task show <id>` and `get_task` carry the
`count` of the note, and the Markdown of the task names it.

### The history

Every change of the body, the title, the status, the chain, the predecessors, the conflicting
tasks or the checks keeps the earlier version of the task, with the time and the session of the
change.
`rattorney task history <id>` reads them in the order of the changes, and the notes
alone change no state - they do not make a version.

### The opportunistic maintenance of the projects

A project that nobody works on and that has changed since its last maintenance pass
drifts: the drift is only found when somebody looks for it. `rattorney task maintenance`
plans that look:

```bash
rattorney task maintenance [--create] [--project <id>] [--model <name>] [--room-estimate <n>] [--limit <n>] [--cooldown-hours <n>] [--min-commits <n>]
```

Without `--create` the command writes nothing: it prints the plan - every project of the
workspace, why it is held back or why it is eligible, and the task that would be created.
With `--create` it creates the tasks of the eligible projects. A second run creates
nothing while the task of a project is open.

The rules of the plan live in `src/core/project-maintenance.ts` and
`src/core/maintenance-commits.ts` and are pure - they read the facts and they decide, so
that the command line, a tool and a test decide alike:

| Rule | What it holds |
|---|---|
| the lock (1A) | a project is worked on when a session holds one of its tasks with a lease that has not run out, or when a request of a session is still open and names one of its tasks - such a project gets no pass |
| qualifying commits | only commits touching code, tests, or runtime configuration count; `%DOC ---`/`%REQ ---` commits and commits touching only Markdown docs/changelogs, requirement/spec metadata, visual assets, or `package.json`/`package-lock.json` metadata are ignored |
| the pass (3A) | a project is eligible when it is idle, when no maintenance task of it is open, when it has at least `--min-commits` (default `1`) qualifying commits since its last closed maintenance pass, and when its last closed pass is older than `--cooldown-hours` (default `24`; `0` disables cooldown, and never-maintained projects have no cooldown) |
| the order | the eligible projects come first, the ones with the most changes before the ones with fewer, and the id breaks a tie - `--limit` takes the first of them |

The projects are the ones that reqcoon registers in `.reqcoon/projects/*.json`, and the
root of a project is the `system.root` of its manifest, relative to the directory of the
manifest. A root that leaves the workspace is refused (`no-root`), so that the scan never
walks out of the workspace, and a project whose checkout belongs to a separate Git
repository outside the workspace repository is skipped (`external-repo`), because batch
runners land only the workspace repository.

The pass of a project is a task of the chain `project-maintenance`, marked as batch work:
`--model` names the model that runs it (the model of quotapus by default) and
`--room-estimate` the share of the week it is expected to use. The body of the task names
the qualifying commits of the project since its last pass and makes explicit that when a
review finds no real drift, the worker may skip `Maintain`, verify tests at the clean base
commit, and close cleanly with zero commits instead of inventing churn.

### The release status of a repository

A repository that publishes things knows which of them wait for a release; rattorney does not
and does not need to: the repository names the command that answers the question, and rattorney
asks the command.

```json
// .rattorney/release.json
{ "project": "my-workspace", "status": { "kind": "command", "command": "node status.mjs --json" } }
```

The answer of the command is a JSON object: every tool that carries unreleased changes, with the
task of the ones that wait for a release.

```json
{ "tools": [ { "tool": "a-tool", "summary": "why it waits", "task": { "title": "release a-tool", "body": "...", "check": "..." } } ] }
```

`rattorney task maintenance` asks the command and creates the task that the command names, in the
project that the repository names - and never a second task while an open task of that project
carries the title. `rattorney land` asks the same command and prints one line per tool that
carries unreleased changes, and creates nothing.

The rule of the nudge lives in the repository, because the rule knows the tools: rattorney reads
the title, the body and the check of the task and learns nothing else. A repository that names no
command has no release status, and rattorney creates no release task.

### The batch work and its model

A task that runs in a room of a subscription is **batch work**: it is marked with a model and
a share of the week.

```bash
rattorney task create --project <id> --title "<title>" --batch-model <model> --room-estimate <share>
rattorney task update <id> --batch-model <model> --room-estimate <share>
```

The model may be left out. A marking that names no model takes the model of the first rule
that names the project of the task, else the default model of the configuration. Both live in
the `batch` section of the configuration (`~/.config/rattorney/config.json`):

```json
{
  "batch": {
    "default_model": "minimax-m3.1-flash",
    "model_rules": [{ "projects": ["quotapus", "taskybara"], "model": "minimax-m3.1-flash" }]
  }
}
```

A configuration that names no default model refuses such a marking and says which key sets
it: `batch.default_model`. A rule without a project or without a model is refused when the
configuration is read.

**The model is checked against the models that are served.** The check runs in this order:

| Step | What it asks | What it holds |
|---|---|---|
| 1 | quotapus (`GET /v1/models`) | the models it serves right now - a model it does not serve is refused, and the served models are named |
| 2 | the registry of the tools of the machine | the models quotapus wrote there the last time it answered - the list may be outdated, and the run warns that it is |
| 3 | neither | the model could not be checked - the task is marked, and the run warns that |

For both the model check (`GET /v1/models`) and the weekly-share reading at claim and close
(`GET /limits`), rattorney resolves the quotapus base URL from `RATTORNEY_QUOTAPUS_URL`, then
`QUOTAPUS_REMOTE_URL` (empty string opts out to loopback), then optional
`$XDG_CONFIG_HOME/quotapus/remote.env` (`~/.config/quotapus/remote.env`), then
`http://127.0.0.1:8791`, and attaches `Authorization: Bearer` when `QUOTAPUS_API_TOKEN` is set
(in env or, when using the URL from `remote.env`, in `remote.env`).

### The room plans

quotapus writes the room plan of a batch task (`rattorney task plan <id> --json '<plan>'`).
A plan is of one of these kinds:

| Kind | What it holds |
|---|---|
| `windows` | the windows in which the task may run - the ready list holds the task while a window includes the moment |
| `next-week` | the task runs in the week that comes - the task is not ready |
| `unknown` | quotapus does not know the room yet - the task is not ready |
| `unconfigured-model` | the model of the task is not configured, so no room can be booked - the task is not ready |

## The incidents

An incident is a problem under investigation. It carries a severity (`low`, `medium`,
`high`, `critical`), a status (`open`, `investigating`, `mitigated`, `resolved`), the
evidence that was seen, the root cause, and the tasks that remediate it.

```bash
rattorney incident open   --project <id> --title "<title>" --severity low|medium|high|critical [--evidence "..."]
rattorney incident list   [--project <id>] [--status <...>]
rattorney incident show   <id>
rattorney incident update <id> [--status investigating|mitigated|resolved] [--root-cause "..."] [--link-task <taskId>]
```

When an incident is moved to `resolved` while one or more linked remediation tasks
(`remediationTaskIds`) remain `open`, `ongoing`, or `blocked`, `incident update` (and MCP
`update_incident`) emits a non-blocking warning (`openRemediationTasks` and `warning` in the JSON
response, plus a `rattorney.incident.warned` log line) listing each unfinished task and its
`rattorney task close <shortId>` way-out command. Similarly, `rattorney land` emits a non-blocking
post-landing warning whenever a task tagged in landed commit subjects (`{t-xxxxxx}`) or still
claimed by the landing session remains `open` or `ongoing`, naming the verification/close commands
that resolve it.

## The memories

A memory is what a later session should not have to find again: retrospective knowledge
tagged with an optional `--kind` (`decision`, `mechanism`, `preference`, or `episode`).
Standing action rules belong in gates, `rizzstructions`, or `AGENTS.md`, and next steps
belong in tasks. A memory is written once and never rewritten - a wrong memory is
superseded by a new one that names it, and superseded memories are omitted from `list` and
`search` by default unless `--include-superseded` (or `includeSuperseded: true` in MCP) is
passed.

```bash
rattorney memory add      --title "<title>" (--body "<md>" | --body-file <path> | --stdin) [--kind decision|mechanism|preference|episode] [--date YYYY-MM-DD] [--tags a,b] [--id <id>] [--supersedes <id1,id2>]
rattorney memory list     [--kind decision|mechanism|preference|episode] [--tags a,b] [--since <date>] [--until <date>] [--supersedes <id>] [--include-superseded] [--limit <n>] [--as-json]
rattorney memory show     <id> [--as-json]
rattorney memory search   "<text>" [--kind decision|mechanism|preference|episode] [--tags a,b] [--since <date>] [--until <date>] [--include-superseded] [--limit <n>] [--as-json]
rattorney memory import   --dir <folder> [--index <index.json>] [--dry-run]
rattorney memory export   --out <folder>
```

## The interfaces

The work is reachable through three faces, and the rules of the engine hold in all of
them:

- **The command line** - `rattorney task ...`, `rattorney incident ...`,
  `rattorney memory ...`.
- **The MCP server** - `rattorney mcp` offers 26 tools over JSON-RPC 2.0 on stdio: the
  seven of the request contract, `create_session_worktree`, `focus_work`, the thirteen of the work (`list_tasks`, `list_ready_tasks`,
  `get_task`, `get_task_history`, `list_incidents`, `get_incident`, `create_task`, `claim_task`,
  `release_task`, `update_task`, `close_task`, `report_incident`, `update_incident`) and
  the four of the memories (`add_memory`, `list_memories`, `get_memory`,
  `search_memories`).
- **The OpenCode adapter** - registers the same tools and two more of the request
  contract (`list_session_requests`, `get_request_thread`).

The write of the memory tools is exempt from the request-contract gate: a memory is not a
change of the session's work.

See [The store of the agent's records](couchdb-setup.md) for the databases behind it and
[Remote Service and Remote Store](remote-service.md) for the service that fronts the
store.
