---
title: "UC-RAT-004 — Keep working while the board is down"
draft_state: ai-generated
verified: 2026-12-10
ai_reason: "Updated during Wave B4 requirements review (2026-12-10) for adapter-native wording and clean 7-row offline/sync coverage."
---

# UC-RAT-004 — Keep working while the board is down

> **Status:** Mostly built. Offline snapshot cache, local outbox, ordered coalescing sync, conflict parking, local commit approval, push gate, and health reporting are built; session write warning migrates onto `ide-adapter` in `t-4aae36`.
>
> **Required by:** [PRQ-RAT-002](../intent/PRQ-RAT-002-finish-work-without-waiting.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/store/cached-remote.ts`, `src/store/offline/`, `src/cli/offline-commands.ts`, `src/hooks/git.ts`, `src/hooks/offline-recovery.ts`
>
> **Needs before it can be realised:** migration of session write warning onto `ide-adapter` (`t-4aae36`)

## The story

Simon is on the train without a connection to the board. *With offline caching enabled, a new session reads the cached board snapshot overlaid with local queued writes, reports cache degradation and age in health output, commits locally against local approvals (while pushes wait until synced), and replays queued writes cleanly when the board returns—parking any true conflict for Simon to decide.*

## Actors

developer (primary) · agent

## Trigger

rattorney cannot reach the store or the board, or sync runs after connectivity returns.

## Precondition

`offline_cache` is either enabled (full offline workflow) or disabled (plain fail-closed fallback).

## Basic flow

1. While the board cannot be reached with offline caching on, rattorney answers reads from the cached board snapshot with local queued outbox writes overlaid on top, and persists new writes in a local disk outbox.
2. rattorney reports degradation, snapshot age, queued writes, and parked conflicts in rattorney's health output.
3. rattorney approves local commits against local approvals and refuses pushes until the ledger entry is synced to the board.
4. When sync runs, rattorney replays queued writes to the board in creation order, coalescing repeated edits to the same record without self-conflict.

## Alternative flows

- **1a. Offline caching is turned off while the store cannot be reached:** rattorney uses the plain board client, allows store-dependent writes through `ide-adapter` with a warning, refuses every agent commit, and accepts owner commits with a warning.
- **4a. The board refuses a queued write because the record changed on the board:** rattorney parks the refused write alongside the board version until the developer resolves the conflict in favour of the board or the client.

## Postcondition

**After success:** Local work continues offline without data loss, pushes wait for synced ledger entries, and concurrent board changes are never silently overwritten.

**If it fails:** Unconfirmed writes remain in the local outbox, and conflicts stay parked until explicitly resolved.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | With offline cache off during outage, writes warn and agent commits fail closed while owner commits warn | test |
| 2 | With offline cache on, reads overlay queued outbox writes on cached snapshots, health reports degradation/counts, commits approve locally, and pushes wait for synced ledger entries | test |
| 3 | Sync replays queued writes in order with coalescing and parks divergent records for board/client conflict resolution | test |
