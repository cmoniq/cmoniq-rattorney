---
title: "PRQ-RAT-002 — Agents finish work without waiting for approval"
draft_state: ai-generated
verified: 2026-11-29
ai_reason: "Written from the proposal that the developer approved on 2026-11-29, with his later decisions added. He has not reviewed this page itself."
---

# PRQ-RAT-002 — Agents finish work without waiting for approval

> **Pillar:** 1 — Intent ↔ Execution
>
> **Vision:** [VIS-RAT-001](../vision/VIS-RAT-001-accountable-autonomous-agent-execution.md)

## Statement

Agents shall be able to finish requested work without the developer's approval of each
step.

## Rationale

the developer starts several sessions and does something else. If every step waits for him,
he is the bottleneck. Most mistakes can be corrected later.

## Scope

**In scope:** the work from the request to the recorded result. Chat needs only a
one-line note. For a small request, one line for the reading and one for the validation are enough.

**Not in scope:** important questions (PRQ-RAT-001); automated supervisor merges, releases and deployments, which
have their own rules; checking before an action that cannot be undone.

## Success evidence

An agent can finish a normal request without any approval by the
developer. The only necessary waiting is for an answer to an important question, or for a boundary
outside this requirement.
