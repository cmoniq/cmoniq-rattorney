---
title: "UC-RAT-002 — Coordinate work across several sessions"
draft_state: ai-generated
verified: 2026-12-10
ai_reason: "Updated during Wave B4 requirements review (2026-12-10): focused on task dependencies, exclusive claims, request/commit linking, verification gates, listing ergonomics, and quotapus batch scheduling; parallel write/commit guards moved to UC-RAT-005."
---

# UC-RAT-002 — Coordinate work across several sessions

> **Status:** Built.
>
> **Required by:** [PRQ-RAT-001](../intent/PRQ-RAT-001-agents-do-what-the-developer-asked-for.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/core/work-engine.ts`, `src/core/work-link.ts`, `src/core/work-batch.ts`, `src/core/task-lease.ts`, `src/core/task-short-id.ts`, `src/core/room-plan.ts`
>
> **Needs before it can be realised:** nothing

## The story

the developer wants to rebuild a multi-step release process across several sessions. *An agent breaks the work into dependent tasks (marking background tasks as batch tasks for `quotapus` room planning). One session claims the first ready task, works on it with automatic request and commit linking, records verification checks, and closes the task once every check passes.*

## Actors

developer (primary) · agent

## Trigger

The developer or an agent creates, lists, claims, updates, schedules, or closes multi-session tasks.

## Precondition

The store is reachable (or offline cache is active under UC-RAT-004).

## Basic flow

1. The agent divides work into tasks with verification checks and dependency links (optionally marking batch tasks with a `quotapus` model and weekly room estimate).
2. When listing tasks, rattorney returns compact summaries without task bodies, excluding tasks with unclosed dependencies (and batch tasks outside their scheduled 5-hour room-plan window) from the ready list.
3. A session claims a ready task exclusively; for a batch task, rattorney records the `quotapus` weekly share left at claim.
4. While the session holds exactly one active claim, rattorney automatically links new unattached requests and approved commits to that task.
5. The agent verifies checks and closes the task; for a batch task, rattorney records the remaining share and measured use.

## Alternative flows

- **2a. A short task ID matches more than one task:** rattorney refuses the command and names the matching tasks.
- **3a. Another session holds an active claim:** rattorney refuses the new claim; late mutations with a replaced claim are refused as well.
- **5a. A verification check is open or failed:** rattorney refuses to close the task as `completed` unless forced.

## Postcondition

**After success:** Tasks progress in dependency order with exclusive ownership, linked requests and commits, verified completion, and measured batch usage.

**If it fails:** Two sessions never hold an active claim on the same task, and replaced claims cannot mutate task state.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | Unclosed dependencies and out-of-window batch tasks stay out of the ready list | test |
| 2 | Exclusive leases block concurrent claims and replaced-claim mutations | test |
| 3 | Requests and approved commits link automatically to claimed tasks, and open/failed checks block non-forced completion | test |
| 4 | Batch tasks track `quotapus` weekly share left at claim and close and record measured use | test |
