---
title: "UC-RAT-001 — Ensure that my agent does what I asked for"
draft_state: ai-generated
verified: 2026-12-24
ai_reason: "Updated during Wave B4 requirements review (2026-12-10) and aligned with SRQ-RAT-126: focused on request readings, requirement grounding, blocking questions, carried judgement-needed decisions, and pre-work read/write gates via ide-adapter."
---

# UC-RAT-001 — Ensure that my agent does what I asked for

> **Status:** Built. Pre-reading read-budget, write-gate, focus-gate, and requirement-grounding session hooks all run through `ide-adapter`.
>
> **Required by:** [PRQ-RAT-001](../intent/PRQ-RAT-001-agents-do-what-the-developer-asked-for.md), [PRQ-RAT-002](../intent/PRQ-RAT-002-finish-work-without-waiting.md), [PRQ-RAT-003](../intent/PRQ-RAT-003-problems-stay-visible.md)
>
> **Realised by:** `src/core/engine.ts`, `src/core/questions.ts`, `src/core/requirement-refs.ts`, `src/core/requirement-context.ts`, `src/core/requirement-gate.ts`, `src/core/requirement-search.ts`, `src/core/write-detect.ts`, `src/adapters/read-budget-tool.ts`, `src/adapters/session-contract-tool.ts`, `src/adapters/request-tool-core.ts`, `src/adapters/reply-contents.ts`

## The story

the developer asks for a longer timeout, but there are two. *The agent asks which one the developer means, and waits. After the developer's answer, the agent changes only that one, checks the result, and commits exactly what was checked (UC-RAT-005). In the reply, the agent explains the one thing that is uncertain. The developer did not have to approve any step.*

## Actors

developer (primary) · agent

## Trigger

The developer asks an agent for something in a coding session.

## Precondition

The agent works with rattorney connected through `ide-adapter`, and the store is reachable (otherwise UC-RAT-004).

## Basic flow

1. The developer sends a message.
2. Before recording a reading, reads are unlimited by default (`limit: 0` in the default charter); when the active charter sets a positive pre-reading read limit, rattorney enforces it through `ide-adapter`, attaching remaining-read countdown warnings to allowed reads and refusing reads beyond the limit only after a warning notice reached a confirmed host handoff boundary.
3. The agent records how the agent understands the request, citing valid requirement references where requirements govern the work; while `reqcoon` is registered and enabled and the workspace registers projects, tracked edits require a fresh requirement context covering the owning project (`SRQ-RAT-187`, `SRQ-RAT-188`).
4. While the latest message blocks writes, rattorney blocks detected writes through `ide-adapter`.
5. Once the reading is recorded with no blocking question, the agent works and records a validation with expected result and evidence.
6. When every request of the message is validated, a blocking question is recorded, or a chat note is recorded, rattorney tells the agent what the reply to the developer has to contain, including the requests of earlier messages settled since the message arrived.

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
| 2 | Valid requirement references are preserved on readings, and tracked writes in workspaces with registered `reqcoon` projects require a fresh covering requirement context | test |
| 3 | Blocking questions stay ordered, unresolved, and visible, prevent auto-acceptance, and do not block unrelated requests | test |
| 4 | Pre-reading read budgets and write blocks are enforced through `ide-adapter` | test |
