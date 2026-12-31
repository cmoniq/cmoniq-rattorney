# Native Decision Record: Deferred Task Wake-Up Guidance (`t-cc27f0`)

## Underlying Need

Waiting (`backlog` or `blocked`) tasks carrying a `wakeUp` trigger (`after`, `cue`, or both) should surface quietly and deterministically (zero LLM calls) only when their condition holds for the active session, without leaking tasks from a shared store into unrelated sessions, without exceeding two nudges per turn, and without spending suppression allowance on deferred, observe-only, failed, or snapshot-superseded deliveries.

## Private / Owner-Only Task State vs Shared Signals

| Decision | Evidence & Owner-Only State (`rattorney`) | Classification |
|---|---|---|
| Waiting task eligibility (`backlog` / `blocked` + valid `wakeUp`, excluding `open`, `ongoing`, `resolved`, `dropped`, `declined`, `superseded`) | Private task store (`store.listTasks({ statuses: ["backlog", "blocked"] })`, `buildDeferredWakeupsSnapshot` omitting bodies and notes) | **Owner-only task state** — independent onboarding cannot inspect `rattorney`'s private store or task status transitions |
| Snooze suppression (`wakeUp.snoozedUntil > today` in UTC) & UTC midnight rollover | Private `TaskWakeUp.snoozedUntil` / `after` fields evaluated against UTC ISO calendar date (`YYYY-MM-DD`) | **Owner-only task state** |
| Date-only active-project scoping | Claimed task `project` (owner-only store), active session focus `target:<project>` (`readFocus`), and `rizzstructions` `target` handbooks (`GET /state?namespace=target`) / `contribute.match.projects` gate on Turn 1 | **Hybrid** (owner-only claimed task + shared `rizzstructions` scope facts) |
| Deterministic cue matching (`paths`, `commands`, `keywords`, `projects`) | Owner-only `TaskWakeCue` rules + per-`(program, session)` command/path history (`recentCommands`, `recentPaths`), governing prompt, and active request texts (`openRequests`) | **Owner-only policy + shared session signals** |
| Per-turn allowance (max 2 per turn), overflow count, and exact revision-to-taskIds charging | Owner-owned persisted `publishedBatches: [{ revision, taskIds, turnKey }]` reconciled strictly against generic `GET /state?...&contribution=rattorney/deferred-wakeup` `deliveredRevision` | **Owner-only accounting backed by generic confirmed handoff evidence** |
| Advisory nature (zero write refusal) | Low-priority `rattorney/deferred-wakeup` contribution (`wireId: "deferred-wakeup"`, `cadence: "step"`, `pace: { perRevision: true }`) | **Guidance only** (never blocks tool calls; write gates stay separate in `evaluateWriteGates`) |

## Intervention & Silence Rules

- **Emit** (at most 2 tasks per turn, noting `+N more due`) as `rattorney/deferred-wakeup` (`wireId: "deferred-wakeup"`, `priority: "low"`) naming each task's `shortId`, `project`, `status`, `title`, trigger reason, and exact CLI commands:
  - Open: `rattorney task update <shortId> --status open`
  - Snooze: `rattorney task snooze <shortId> --until <YYYY-MM-DD>`
  - Drop: `rattorney task close <shortId> --resolution dropped`
- **Stay silent / withdraw** when:
  - `features.tasks === false` or `rattorney` is disabled in `cmoniq-tools.json`.
  - No waiting (`backlog`/`blocked`) task has a valid `wakeUp` trigger.
  - Task is promoted (`open`/`ongoing`), closed, or snoozed (`today < snoozedUntil`).
  - Both `after` and `cue` are set and either half fails (`AND` semantics).
  - Date-only task's `project` does not match the session's active projects.
  - Task ID was already confirmed emitted in this session (`nudgedTaskIds`), or 2 tasks were already confirmed emitted in the current turn (`shownInTurn`).
  - A previously queued (unconfirmed) batch becomes ineligible (snoozed/closed/promoted) before emission: `rattorney` publishes `withdraw: true` so `rizzstructions` drops it cleanly.

## Reproducible Synthetic Match and Non-Match

- **Synthetic match:**
  - Task: `{ id: "task:2026-12-26T18-00-00-000Z-revisit-grouping", shortId: "t-abc123", title: "Revisit request grouping", project: "rattorney", status: "backlog", wakeUp: { after: "2027-01-02", cue: { keywords: ["grouping"] } } }`
  - Input: `nowMs = Date.parse("2027-01-02T00:00:00.000Z")`, `prompt = "review grouping rules"`
  - Result: `evaluateDeferredWakeupMatches` returns `shown: [{ task, reason: 'due since 2027-01-02 + matched keyword "grouping"' }]`, `overflowCount: 0`.
- **Synthetic non-match (UTC boundary & unrelated project):**
  - Same task at `nowMs = Date.parse("2027-01-01T23:59:59.999Z")` -> `undefined` (silent before UTC rollover).
  - Date-only task (`project: "rattorney"`, `wakeUp: { after: "2027-01-02" }`) in a session with `activeProjects: ["quotapus"]` at `2027-01-02T12:00:00.000Z` -> `undefined` (silent; zero cross-session leak).

## Safety & Compatibility Boundaries

- Wake-ups remain strictly advisory (`priority: "low"`), never gating edits or commits.
- When `rizzstructions` advertises `contributionContract >= 1`, `rattorney` evaluates and publishes `rattorney/deferred-wakeup` per session (keeping `features.tasks` independent of `features.requests`).
- For pre-contract `rizzstructions` services (`contributionContract` absent), `task-wakeup-publish.ts` continues failing open with legacy machine-wide `deferred-wakeups` snapshots.
