---
title: "UC-RAT-007 — Land my work"
draft_state: ai-generated
verified: 2026-12-14
ai_reason: "Written from the landing draft v2 that Simon approved on 2026-12-14: one landing concept in rattorney, generic steps built in, personal steps as configuration."
---

# UC-RAT-007 — Land my work

> **Status:** Partly built. The landing core (refusals, header and ledger check, backup ref, rebase, push or local
> fast-forward, landed ref) and the opt-in wait for the pipeline of the landed commit are built; the automatic
> local-or-push landing, the approvals that have not reached the board, the guard of the primary checkout, the
> realignment, the documentation warning, the `land.before`/`land.after` commands and the messages that name the
> next command are open.
>
> **Required by:** [PRQ-RAT-002](../intent/PRQ-RAT-002-finish-work-without-waiting.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/land/`, `src/cli/land-commands.ts`

## The story

An agent finished the work of a branch in its own worktree. It runs `rattorney land`, and the work arrives on the
local base branch - and on the remote when the base branch tracks one and the remote answers. When the remote is out of
reach, the landing stays local and is pushed along with the next landing that reaches it. Uncommitted work in the
primary checkout is never touched. What rattorney cannot do itself - steps of the developer's own setup - runs as the
configured commands before and after the landing. Every refusal and every open end names the command that resolves it.

## Actors

agent (primary) · developer · remote · board

## Trigger

The work of a branch in a linked worktree is committed and approved.

## Precondition

The branch sits in a linked worktree, not in the primary checkout.

## Basic flow

1. The agent runs `rattorney land` in the worktree of the branch.
2. rattorney checks the branch, the commit headers, the approvals and the `land.before` commands of the repository.
3. rattorney rebases the branch onto the local base branch, records the commits the rebase replaced, and moves the
   local base branch forward without touching uncommitted work of the primary checkout.
4. When the base branch tracks a remote and the remote answers, rattorney sends its queued writes to the board and
   pushes the base branch.
5. rattorney runs the enabled after-landing features and the `land.after` commands, then removes the worktree and its
   branch.
6. rattorney reports what landed, whether it was pushed, and what is left - each with the command that resolves it.

## Alternative flows

- **2a. A commit is not approved, or a `land.before` command fails:** rattorney refuses and changes nothing.
- **3a. The rebase conflicts:** rattorney aborts; the branch keeps its commits and the backup ref holds its tip.
- **3b. A landed commit touches a file that is uncommitted in the primary checkout:** rattorney refuses; the branch stays.
- **4a. The remote does not answer:** the landing stays on the local base branch, marked; the result names the deferred
  push, and the next landing that reaches the remote pushes it along.
- **5a. An after-landing step fails:** rattorney warns; the landing stands.

## Postcondition

**After success:** The approved work is on the local base branch and, where the remote answered, on the remote; every
rewritten commit is in the ledger; uncommitted work of the primary checkout is untouched.

**If it fails:** Nothing is published that is not approved, the remote is never overwritten, and the branch keeps its
commits.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | A landing moves the local base branch and pushes only when the base branch tracks a remote that answers; a silent remote leaves the landing local, marked and named | test |
| 2 | Unapproved commits are refused; approvals that have not reached the board are accepted; replaced commits are recorded before the base branch moves | test |
| 3 | Uncommitted files of the primary checkout stay byte-identical, and a landing that would touch one is refused | test |
| 4 | Every refusal, warning and open end names the command that resolves it | test |
