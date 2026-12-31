---
title: "PRQ-RAT-004 — Work continues across sessions and outages"
draft_state: ai-generated
verified: 2026-11-29
ai_reason: "Written from the proposal that the developer approved on 2026-11-29, with his later decisions added. He has not reviewed this page itself."
---

# PRQ-RAT-004 — Work continues across sessions and outages

> **Pillar:** 1 — Intent ↔ Execution
>
> **Vision:** [VIS-RAT-001](../vision/VIS-RAT-001-accountable-autonomous-agent-execution.md)

## Statement

The developer's work shall be able to continue across sessions and outages.

## Rationale

A session ends, and the next one knows nothing about it. The developer would have to explain
everything again, or work would be done twice. When the remote server is down, the records are missing just
when a session needs them.

## Scope

**In scope:** tasks, notes, memories, the fallback for an outage, and the sync after it.

**Not in scope:** the backup of the remote server; restoring files that were never committed; knowledge that
was never recorded; the facts about projects, which belong to reqcoon.

## Success evidence

A new session can continue from recorded information without the developer
explaining it again. After an outage, every record saved on this computer is on the remote server, waiting
for the sync, or visible as a conflict or a rejected change. **The outage part is planned.**
