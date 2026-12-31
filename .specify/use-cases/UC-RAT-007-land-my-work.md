---
title: "UC-RAT-007 — Land my work"
draft_state: ai-generated
verified: 2026-12-14
ai_reason: "Written from the landing draft v2 that the developer approved on 2026-12-14: one landing concept in rattorney, generic steps built in, personal steps as configuration."
---

# UC-RAT-007 — Land my work

> **Status:** Built. Serialized landing under repo-wide `<git-common-dir>/rattorney-land.lock`, preflight/header/local-ledger checks, backup ref, rebase, single-writer push (or local-only fast-forward when no remote is configured), unified `refs/landed/` mark, primary checkout guard and lossless realignment (`SRQ-RAT-164`), documentation warning, `land.before`/`land.after` hooks, opt-in post-lock pipeline wait, and way-out messages are built.
>
> **Required by:** [PRQ-RAT-002](../intent/PRQ-RAT-002-finish-work-without-waiting.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/land/`, `src/cli/land-commands.ts`

## The story

An agent finished the work of a branch in its own worktree. It runs `rattorney land`, which acquires a repo-wide
advisory lock (`<git-common-dir>/rattorney-land.lock`) so parallel worktrees serialize cleanly without racing rebase,
push, primary checkout sync, or `land.after` hooks. Where the repository has a configured remote, `origin/main` is the
single writer: the work is pushed to the remote, marked under `refs/landed/`, and the primary checkout is synchronized
(with automatic lossless realignment when safe). If the configured remote cannot be reached, rattorney refuses loudly
without touching local `main` — keeping unpushed commits safely on the session branch and pointing at retrying later or
branching follow-up work via `rattorney worktree create ... --from <branch>`. Repositories without any remote land on
the local base branch automatically. Uncommitted work in the primary checkout is never touched. What rattorney cannot do
itself — steps of the developer's own setup — runs as the configured commands before and after the landing. Every
refusal and every open end names the command that resolves it.

## Actors

agent (primary) · developer · remote · board

## Trigger

The work of a branch in a linked worktree is committed and approved.

## Precondition

The branch sits in a linked worktree, not in the primary checkout.

## Basic flow

1. The agent runs `rattorney land` in the worktree of the branch.
2. rattorney acquires the repo-wide advisory lock `<git-common-dir>/rattorney-land.lock` (reclaiming stale dead-PID
   locks on the same host, waiting if another landing is active).
3. rattorney checks the branch, the commit headers, the local SQLite commit ledger, and the `land.before` commands of
   the repository.
4. rattorney rebases the branch onto the fetched remote base branch (or local base branch when no remote exists),
   records the commits the rebase replaced in the local SQLite ledger, publishes the base branch without force, marks
   `refs/landed/<branch>/<time>`, and advances the primary checkout without touching uncommitted work there.
5. While still holding the landing lock, rattorney runs the enabled after-landing features and the `land.after`
   commands, removes the worktree and its branch when appropriate, and releases the lock.
6. If `pipelineWait` is enabled, rattorney waits for the remote pipeline status after releasing the lock so other
   worktrees can begin landing immediately.
7. rattorney reports what landed, whether it was pushed, and what is left — each with the command that resolves it.

## Alternative flows

- **2a. Another landing holds the lock past the wait budget:** rattorney refuses loudly without touching git state,
  naming the holder PID, branch, and way-out command.
- **3a. A commit is not approved, or a `land.before` command fails:** rattorney refuses, releases the lock, and changes
  nothing.
- **4a. The rebase conflicts:** rattorney aborts, releases the lock immediately so other worktrees are not blocked; the
  branch keeps its commits and the backup ref holds its tip.
- **4b. A landed commit touches a file that is uncommitted in the primary checkout:** rattorney leaves the uncommitted
  file byte-identical (refusing the move on local-only repos, or skipping `land.after` with a warning on remote repos).
- **4c. A configured remote does not answer:** rattorney refuses loudly without modifying local `main` (no `--local`
  split-brain fallback), keeping commits safely on the session branch and naming both retrying once online and
  branching dependent work via `rattorney worktree create ... --from <branch>`.
- **5a. An after-landing step fails:** rattorney warns; the landing stands.

## Postcondition

**After success:** The approved work is on the remote base branch (or local base branch when no remote exists), marked
under `refs/landed/`, every rewritten commit is recorded in the local SQLite ledger, and uncommitted work of the primary
checkout is untouched.

**If it fails:** Nothing is published that is not approved, the remote is never overwritten, local `main` is never split
from an unreachable remote, the landing lock is released, and the branch keeps its commits.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | Concurrent landings serialize under `<git-common-dir>/rattorney-land.lock` (including `land.after` hooks), release immediately on conflict, reclaim dead-PID stale locks, and refuse loudly on timeout | test |
| 2 | A landing pushes when the repository has a remote, refuses loudly without touching local `main` if the remote does not answer (no `--local` split-brain fallback), lands locally only when no remote is configured, and marks `refs/landed/` uniformly | test |
| 3 | Unapproved commits are refused; locally recorded approvals in SQLite work even while the shared board is down; replaced commits are recorded before the base branch moves | test |
| 4 | Uncommitted files of the primary checkout stay byte-identical, and every refusal, warning, and open end names the command that resolves it | test |
