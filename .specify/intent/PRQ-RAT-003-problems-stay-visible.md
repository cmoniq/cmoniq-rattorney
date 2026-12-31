---
title: "PRQ-RAT-003 — Problems in agent work stay visible"
draft_state: ai-generated
verified: 2026-11-29
ai_reason: "Written from the proposal that the developer approved on 2026-11-29, with his later decisions added. He has not reviewed this page itself."
---

# PRQ-RAT-003 — Problems in agent work stay visible

> **Pillar:** 1 — Intent ↔ Execution
>
> **Vision:** [VIS-RAT-001](../vision/VIS-RAT-001-accountable-autonomous-agent-execution.md)

## Statement

The developer shall be able to find agent work that may need to be corrected.

## Rationale

"Revise later" only works if the developer can see what is uncertain. A separate list to review would take
more time than it saves. The agent already explains uncertain work in its reply and asks for a
decision. Today, such a request is missing from the list of open requests, and a commit can close it
before the developer has read the reply.

## Scope

**In scope:** uncertain results, open questions, incidents, and the way back from a change to its request.

**Not in scope:** a separate review list; forcing the developer to review; finding every mistake
automatically; undoing changes. The instruction that makes agents explain uncertain work belongs to
`rizzstructions`.

## Success evidence

Uncertain work is explained in the reply. It stays on the list of open requests until it is decided
or accepted, and its history can be read afterwards.
