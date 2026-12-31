---
title: "UC-RAT-005 — Gate commits, parallel writes, and branch guards"
draft_state: ai-generated
verified: 2026-12-10
ai_reason: "Created during Wave B4 requirements review (2026-12-10) by grouping commit-approval gating, ledger recording, claimed-file collision checks, and main/primary-checkout guards into one focused use case."
---

# UC-RAT-005 — Gate commits, parallel writes, and branch guards

> **Status:** Partly built. Commit approval gating, ledger recording, and commit-time claimed-file refusal are built; session write-time collision checks and branch/checkout guards migrate onto `ide-adapter` in `t-4aae36`.
>
> **Required by:** [PRQ-RAT-001](../intent/PRQ-RAT-001-agents-do-what-the-developer-asked-for.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/hooks/git.ts`, `src/hooks/git-approval.ts`, `src/hooks/ledger.ts`, `src/core/main-guard.ts`, `src/core/checkout-guard.ts`, `src/core/isolated-branches.ts`, `src/core/real-path.ts`
>
> **Needs before it can be realised:** migration of write-time session guards onto `ide-adapter` (`t-4aae36`)

## The story

Multiple agent sessions work in parallel across checkouts and worktrees while the developer also commits directly. *rattorney blocks overlapping edits to files claimed by another session in the same checkout, warns on separate worktree copies, applies configured `main` and primary-checkout guard modes, refuses any agent commit whose content does not match its approval, lets owner commits through without tokens, and records every approved commit's request in the ledger.*

## Actors

developer (primary) · agent

## Trigger

An agent attempts a detected write covered by parallel-claim or branch/checkout guards, or a commit is attempted in git.

## Precondition

Git hooks are installed and rattorney is connected through `ide-adapter`.

## Basic flow

1. When a coding agent attempts a detected write targeting the primary checkout of a repository — by file path or by a mutating shell command running inside the primary checkout, outside `link_dirs` of `.rattorney/worktree.json` — rattorney applies the effective mode (`off`, `warn`, or `block`) of the `main` guard and the primary-checkout guard through `ide-adapter`, defaulting the primary-checkout guard to `block` when the repository declares `.rattorney/worktree.json`.
2. When a session attempts a write to or commit of a file claimed by another session's open request in the same checkout, rattorney blocks the write through `ide-adapter` and refuses the commit.
3. When an agent commits, rattorney verifies that a valid approval matches the exact commit content; if valid, rattorney accepts the commit and records the request of that commit in the ledger.

## Alternative flows

- **1a. The primary-checkout guard is in `block` mode:** rattorney refuses the write before execution and names the session worktree path (or `create_session_worktree`) and the override `RATTORNEY_GUARD_CHECKOUT=off`.
- **2a. The claimed file is a separate copy in another worktree:** rattorney warns the agent and allows the write.
- **3a. The commit has no approval or differs from the approved content:** rattorney refuses the commit.
- **3b. rattorney attributes the commit to the owner:** rattorney accepts the commit without an approval token; the rules of the repository that the commit-msg gate reads (the header syntax, the areas, the requirement ids) hold for the owner's own commit as well.

## Postcondition

**After success:** Unapproved or altered agent commits and same-checkout collisions are blocked, guard modes are enforced, and approved commits are traceable in the ledger.

**If it fails:** Refused writes and commits leave the repository unchanged.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | Agent commits without exact content-matching approval are refused; owner commits pass without a token; approved commits record their request in the ledger | test |
| 2 | Claimed files block writes and refuse commits in the same checkout and warn on separate worktree copies | test |
| 3 | `main` and primary-checkout guards enforce `off`, `warn`, or `block` on file writes (including cross-checkout absolute paths) and mutating shell commands targeting the primary checkout, default to `block` when `.rattorney/worktree.json` is declared, allow `link_dirs`, and name the session worktree or `create_session_worktree` on refusal | test |
