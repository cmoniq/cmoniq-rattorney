---
title: "UC-RAT-008 — Install, update, check, uninstall, and manage optional telemetry for rattorney"
draft_state: ai-generated
verified: 2026-12-27
ai_reason: "Approved by the developer (1A, 2026-12-27) from 06_agents_working_directory/process-review/drafts/2026-12-27-spec-reconciliation-cluster-requirements-v2.md."
---

# UC-RAT-008 — Install, update, check, uninstall, and manage optional telemetry for rattorney

> **Status:** Built.
>
> **Required by:** [PRQ-RAT-001](../intent/PRQ-RAT-001-agents-do-what-the-developer-asked-for.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/lifecycle/`, `src/skills/`, `src/cli/telemetry-commands.ts`

## The story

A developer sets up `rattorney` on a machine with `init --yes`, upgrades configurations and compiled skills via `rizzler` with `update`, diagnoses problems with `doctor --json`, optionally manages default-off telemetry and voluntary feedback, and cleanly removes `rattorney` with `uninstall [--purge]`.

## Actors

developer (primary) · coding agent · `rizzler` · Cmoniq tools registry

## Trigger

The developer or an agent runs `rattorney init`, `update`, `doctor`, `uninstall`, `telemetry`, or `feedback`, or changes enabled features.

## Basic flow

1. `rattorney` compiles its usage skills from its rizzdeck via `@cmoniq/cmoniq-rizzler` against enabled features, store backend, machine tools, and IDE, and installs them through `rizzler` (`SRQ-RAT-155`, `SRQ-RAT-156`).
2. On `init --yes`, `rattorney` writes user configuration, prepares the store, writes the user charter, registers `rattorney` in `cmoniq-tools.json`, and installs compiled skills idempotently without modifying existing state on repeat runs (`SRQ-RAT-170`).
3. On `update`, `rattorney` migrates user configurations to the current format and installs compiled skills via `rizzler` again so `rattorney doctor` passes after an upgrade (`SRQ-RAT-171`).
4. On `doctor --json`, `rattorney` checks configuration, store, charter, skills, registry entry, and repository commit-msg hooks and names the repair command for every failing check (`SRQ-RAT-172`).
5. On `uninstall`, `rattorney` removes skills, registry entry, and installed hooks while keeping store and configuration unless `--purge` is passed (`SRQ-RAT-173`).
6. On `telemetry` and `feedback`, `rattorney` keeps network pulses off by default, reports telemetry status in `doctor --json`, dispatches opt-in daily/uninstall pulses only when enabled, records local usage counts, and appends non-blocking pre-idle check-in advisories on `close_task` (`resolution=completed`) when triggered (`SRQ-RAT-191`).

## Postcondition

**After success:** `rattorney` is cleanly installed, upgraded, verified, or removed without altering unrelated tools, and optional telemetry remains off unless explicitly enabled.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | Usage skills compile cleanly from the rizzdeck against enabled features and install/sync through `rizzler` | `test/skills-deck.test.ts`, `test/skills-sync.test.ts` |
| 2 | `init --yes` (idempotent on second run including store), `update`, `doctor --json`, and `uninstall [--purge]` work end-to-end | `test/lifecycle-cli.test.ts` |
| 3 | Optional telemetry, redacted feedback, zero-network default, and `close_task` pre-idle advisories work as specified | `test/lifecycle-cli.test.ts` |

Covered by `SRQ-RAT-155`, `SRQ-RAT-156`, `SRQ-RAT-170`, `SRQ-RAT-171`, `SRQ-RAT-172`, `SRQ-RAT-173` and `SRQ-RAT-191` in [the system requirements](../system-requirements/rattorney.md).
