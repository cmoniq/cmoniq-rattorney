---
title: "UC-RAT-004 — Keep working while the remote server is down"
draft_state: ai-generated
verified: 2026-12-10
ai_reason: "Updated during Wave B4 requirements review (2026-12-10) for adapter-native wording and clean 7-row offline/sync coverage."
---

# UC-RAT-004 — Keep working while the remote server is down

> **Status:** Mostly built. Split workstation storage (`SplitStore`) keeps session request contracts, approval tokens, and the commit ledger in local SQLite while offline snapshot caching, shared work-item outbox, ordered coalescing sync, conflict parking, and health reporting cover `tasks`, `incidents`, and `memories`; session write warning migrates onto `ide-adapter` in `t-4aae36`.
>
> **Required by:** [PRQ-RAT-002](../intent/PRQ-RAT-002-finish-work-without-waiting.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/store/split-store.ts`, `src/store/cached-remote.ts`, `src/store/offline/`, `src/cli/offline-commands.ts`, `src/hooks/git.ts`, `src/hooks/offline-recovery.ts`
>
> **Needs before it can be realised:** migration of session write warning onto `ide-adapter` (`t-4aae36`)

## The story

the developer is on the train without a connection to the remote server. *Session request contracts, commit approval tokens, and the commit ledger always stay in local SQLite (`SplitStore`), so readings, validations, commits, and pushes (when git remote is reachable) never depend on the remote server. With offline caching enabled, a new session reads shared work items (`tasks`, `incidents`, `memories`) from the cached board snapshot overlaid with local queued writes, reports cache degradation and age in health output, and replays queued shared work-item writes cleanly when the remote server returns—parking any true conflict for the developer to decide.*

## Actors

developer (primary) · agent

## Trigger

rattorney cannot reach the remote server, or sync runs after connectivity returns.

## Precondition

`offline_cache` is either enabled (shared work-item offline workflow) or disabled (plain fail-closed fallback for board-backed queries); when `backend: "remote"` is configured, `SplitStore` routes session request contracts, approval tokens, and the commit ledger to local SQLite automatically.

## Basic flow

1. Session request contracts, approval tokens, and the commit ledger read and write directly against local SQLite (`SplitStore`) on the workstation regardless of board reachability.
2. While the remote server cannot be reached with offline caching on, rattorney answers reads of shared work items (`tasks`, `incidents`, `memories`) from the cached board snapshot with local queued outbox writes overlaid on top, and persists new shared work-item writes in the shared workstation outbox on disk.
3. rattorney reports degradation, snapshot age, queued writes, parked conflicts, and local SQLite health in rattorney's health output.
4. `pre-commit`, `post-commit`, and `pre-push` verify approvals and ledger entries fail-closed against local SQLite without waiting on board sync.
5. When sync runs, rattorney replays queued shared work-item writes to the remote server in creation order, coalescing repeated edits to the same record without self-conflict.

## Alternative flows

- **2a. Offline caching is turned off while the store cannot be reached:** rattorney uses the plain board client for shared work items, allows store-dependent writes through `ide-adapter` with a warning when the store is unavailable, refuses unapproved agent commits fail-closed, and accepts owner commits with a warning.
- **5a. The remote server refuses a queued write because the record changed on the remote server:** rattorney parks the refused write alongside the remote server version until the developer resolves the conflict in favour of the remote server or the client.

## Postcondition

**After success:** Local session contracts, commits, and shared work-item changes continue offline without data loss, and concurrent board changes are never silently overwritten.

**If it fails:** Unconfirmed shared work-item writes remain in the local outbox, and conflicts stay parked until explicitly resolved.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | Session request contracts, approval tokens, and commit ledger entries live in local SQLite (`SplitStore`) and verify commits/pushes fail-closed independently of board reachability | test |
| 2 | With offline cache on, shared work-item reads overlay queued outbox writes on cached snapshots and health reports degradation/counts/local store health | test |
| 3 | Sync replays queued shared work-item writes in order with coalescing and parks divergent records for board/client conflict resolution | test |
