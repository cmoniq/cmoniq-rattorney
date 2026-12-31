---
title: "UC-RAT-003 — Keep decisions, incidents, and the reasons for changes available"
draft_state: ai-generated
verified: 2026-12-10
ai_reason: "Updated during Wave B4 requirements review (2026-12-10) to include task diff queries (--diff --since) alongside memories, incidents, request continuation history, and versioned task history."
---

# UC-RAT-003 — Keep decisions, incidents, and the reasons for changes available

> **Status:** Built.
>
> **Required by:** [PRQ-RAT-003](../intent/PRQ-RAT-003-problems-stay-visible.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/core/memory-engine.ts`, `src/core/work-incident-engine.ts`, `src/core/task-history.ts`, `src/core/task-diff.ts`, `src/core/view_engine.ts`
>
> **Needs before it can be realised:** nothing

## The story

Months later, the developer sees a check and wonders why it exists. *An agent searches immutable memories, filters open or resolved incidents with their linked repair tasks, reads the request continuation thread, and inspects task version history or recent diffs (`--diff --since`) to reconstruct every decision.*

## Actors

developer (primary) · agent

## Trigger

The developer or an agent records or queries memories, incidents, request chains, or task version histories and diffs.

## Precondition

The record exists in the store (or offline cache under UC-RAT-004).

## Basic flow

1. The developer or agent stores immutable memories (optionally referencing a superseded earlier memory), records incidents with repair-task links, or updates tasks while rattorney preserves each prior task version with timestamp and session.
2. When searching memories, rattorney returns every memory matching the query across title, tags, or body.
3. When requesting incidents by status, rattorney lists matching incidents with their repair-task links.
4. When requesting request history or task history (or `--diff --since <time>`), rattorney returns the continuation chain, chronological versions, or only changes after the given timestamp.

## Alternative flows

- **1a. A create command uses an existing memory or task ID:** rattorney refuses to overwrite the existing record and its versions.

## Postcondition

**After success:** Past decisions, incidents, request threads, and task versions remain intact and queryable without overwriting prior history.

**If it fails:** Lookups mutate no records, and no stored memory or task version is overwritten.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | Stored memory text remains immutable, superseding links are preserved, and search matches title, tags, and body | test |
| 2 | Incidents keep repair-task links and filter cleanly by status | test |
| 3 | Request continuation history, chronological task versions, and `--diff --since` diffs return accurate history without overwriting prior versions | test |
