---
title: "UC-RAT-001 — Ensure that my agent does what I asked for"
draft_state: ai-generated
verified: 2026-12-10
ai_reason: "Updated during Wave B4 requirements review (2026-12-10) and aligned with SRQ-RAT-126: focused on request readings, requirement grounding, blocking questions, carried judgement-needed decisions, and pre-work read/write gates via ide-adapter."
---

# UC-RAT-001 — Ensure that my agent does what I asked for

> **Status:** Mostly built. Read-budget enforcement runs on `ide-adapter`; write-gate and requirement-search session hooks migrate off OpenCode-only in `t-4aae36`.
>
> **Required by:** [PRQ-RAT-001](../intent/PRQ-RAT-001-agents-do-what-the-developer-asked-for.md), [PRQ-RAT-002](../intent/PRQ-RAT-002-finish-work-without-waiting.md), [PRQ-RAT-003](../intent/PRQ-RAT-003-problems-stay-visible.md)
>
> **Realised by:** `src/core/engine.ts`, `src/core/questions.ts`, `src/core/requirement-refs.ts`, `src/core/requirement-search.ts`, `src/core/write-detect.ts`, `src/adapters/read-budget-tool.ts`, `src/adapters/opencode.ts`
>
> **Needs before it can be realised:** migration of remaining session hooks onto `ide-adapter` (`t-4aae36`)

## The story

Simon asks for a longer timeout, but there are two. *The agent asks which one Simon means, and waits. After Simon's answer, the agent changes only that one, checks the result, and commits exactly what was checked (UC-RAT-005). In the reply, the agent explains the one thing that is uncertain. Simon did not have to approve any step.*

## Actors

developer (primary) · agent

## Trigger

The developer asks an agent for something in a coding session.

## Precondition

The agent works with rattorney connected through `ide-adapter`, and the store is reachable (otherwise UC-RAT-004).

## Basic flow

1. The developer sends a message.
2. Before recording a reading, rattorney enforces the charter's pre-reading read budget through `ide-adapter`, attaching remaining-read countdown warnings to allowed reads and refusing reads beyond the limit.
3. Where the workspace has registered requirements, the agent searches requirements first, and records how the agent understands the request, citing valid requirement references.
4. While the latest message blocks writes, rattorney blocks detected writes through `ide-adapter`.
5. Once the reading is recorded with no blocking question, the agent works and records a validation with expected result and evidence.

## Alternative flows

- **1a. The message asks for no change:** rattorney accepts a one-line chat note as the complete reading. If the agent later records a request for that message, rattorney replaces the chat note with that request.
- **3a. Something important is unclear:** The agent records a blocking question. rattorney keeps blocking questions in order, unresolved, and visible in open requests until a resolution is recorded.
- **3b. An unclear point is marked unimportant:** rattorney accepts the reading without opening a blocking question.
- **3c. The developer moves on to another request in the same session:** rattorney carries earlier undecided `judgement-needed` requests over into the governing message, names each carried request in the reading response, and refuses validation of the governing message until each carried request has an explicit decision (SRQ-RAT-126); earlier unresolved blocking questions remain open and do not block unrelated writes.

## Postcondition

**After success:** Every message has a recorded reading (or chat note), blocking questions remain visible in order until resolved, and pre-work read/write gates prevent ungrounded edits.

**If it fails:** Recorded requests, questions, and evidence remain preserved.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | Chat notes are accepted for no-change messages and replaced when a request is recorded | test |
| 2 | Requirement references are preserved, and task readings without a prior requirement search are refused in tracked workspaces | test |
| 3 | Blocking questions stay ordered, unresolved, and visible, prevent auto-acceptance, and do not block unrelated requests | test |
| 4 | Pre-reading read budgets and write blocks are enforced through `ide-adapter` | test |
