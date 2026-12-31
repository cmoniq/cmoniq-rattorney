---
title: "PRQ-RAT-001 — Agents do what the developer asked for"
draft_state: ai-generated
verified: 2026-11-29
ai_reason: "Written from the proposal that the developer approved on 2026-11-29, with his later decisions added. He has not reviewed this page itself."
---

# PRQ-RAT-001 — Agents do what the developer asked for

> **Pillar:** 1 — Intent ↔ Execution
>
> **Vision:** [VIS-RAT-001](../vision/VIS-RAT-001-accountable-autonomous-agent-execution.md)

## Statement

What agents do for the developer shall stay aligned with what the developer asked for.

## Rationale

the developer writes "raise the timeout to 30 seconds" and does not say which one. An agent
that guesses can build the wrong thing, and everything after that builds on the mistake. With
several sessions, it is also easy to commit something that does not belong to the request.

## Scope

**In scope:** how the agent understands a request, its questions, the changes for the request, the
approval of commits, and overlaps between sessions.

**Not in scope:** what is published, which belongs to the worktree process; deciding what the developer wants; judging how good the code is; stopping an agent
that deliberately avoids the checks.

## Success evidence

A recorded change can be traced to the request it belongs to. Cases in
which an agent built something else are visible as incidents, and can be compared over
time. No number has been set.
