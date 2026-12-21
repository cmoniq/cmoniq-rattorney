---
title: "UC-RAT-006 — Govern charter rules, interfaces, shared store, and state reporting"
draft_state: ai-generated
verified: 2026-12-10
ai_reason: "Created during Wave B4 requirements review (2026-12-10) by grouping charter governance, multi-interface access, input validation, rizzstructions state publication, shared/remote store security, and outcome logging."
---

# UC-RAT-006 — Govern charter rules, interfaces, shared store, and state reporting

> **Status:** Partly built. Charter overrides/validation/printing, supported interfaces, input validation, shared/remote store auth, and CLI/MCP `rizzstructions` state publication are built; adapter charter delivery and host active-request publication migrate in `t-4aae36`; CLI/MCP structured outcome logging (`SRQ-RAT-147`) is open.
>
> **Required by:** [PRQ-RAT-001](../intent/PRQ-RAT-001-agents-do-what-the-developer-asked-for.md), [PRQ-RAT-003](../intent/PRQ-RAT-003-problems-stay-visible.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/charter/`, `src/adapters/instruction.ts`, `src/adapters/mcp-server.ts`, `src/adapters/http-server.ts`, `src/adapters/contract-publisher.ts`, `src/core/input-rules.ts`, `src/store/`, `src/cli/main.ts`
>
> **Needs before it can be realised:** `t-4aae36` (adapter migration) and `t-7fdb55` (`SRQ-RAT-147` outcome logging)

## The story

Simon wants one single source of truth for rattorney's rules (the charter), consistent tools and strict input validation across CLI, MCP, HTTP service, and `ide-adapter`, authenticated shared persistence, live contract-state updates to `rizzstructions`, and structured outcome logs for trace inspection.

## Actors

developer (primary) · agent · ecosystem tools (`rizzstructions`, `cmon-logging`)

## Trigger

The developer customises or validates the charter, a caller invokes rattorney through any supported interface, contract state changes, or a client accesses the shared remote store.

## Precondition

rattorney is configured with a store (local or authenticated remote service) and optional developer charter overrides.

## Basic flow

1. rattorney derives all agent-facing rules solely from the charter in use (applying developer overrides by rule ID), delivers those rules through `ide-adapter`, and validates or prints the charter in use on request.
2. rattorney provides the request tools across every supported interface (CLI, MCP, HTTP service, `ide-adapter`) and validates readings and task mutations against rattorney's input specification, naming any invalid value, rule, and example on refusal.
3. rattorney persists every record in a store shared across sessions, serving remote clients through rattorney's remote service where configured and refusing protected requests without a valid token.
4. Whenever session request-contract state changes, rattorney sends the contract snapshot (or non-offline store error) to `rizzstructions` tagged with `(program, session ID, contract)` and publishes active requests for the host interface.
5. Whenever rattorney answers or refuses a CLI command or MCP tool call, rattorney writes one structured outcome log line carrying `command`, `interface`, `records`, `exit_code`, and `duration_ms`.

## Alternative flows

- **1a. The charter contains invalid entries:** rattorney reports every detected validation problem.
- **3a. A remote request to a protected endpoint has no valid token:** rattorney refuses the request.

## Postcondition

**After success:** All interfaces enforce identical rules and input constraints against one shared authenticated store, `rizzstructions` stays current with session contract state, and CLI/MCP invocations leave structured outcome logs.

**If it fails:** Invalid inputs and unauthenticated remote requests are refused without mutating stored records.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | The charter in use is the sole rule source, applies developer ID overrides, validates all problems, prints on demand, and delivers through `ide-adapter` | test |
| 2 | Supported interfaces expose request tools, enforce rattorney's input specification, share one authenticated store, and publish contract state to `rizzstructions` | test |
| 3 | CLI commands and MCP tool calls write one structured outcome log line (`SRQ-RAT-147`, open) | test (pending) |
