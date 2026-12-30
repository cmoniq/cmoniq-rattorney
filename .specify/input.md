---
title: "Input specification — rattorney"
sidebar_position: 10
description: "The fields that rattorney takes from the agents, the rule of each value and one example."
draft_state: reviewed
reviewed_by: Simon
reviewed: 2026-12-07
---

# Input specification — rattorney

Simon approved and reviewed this specification on 2026-12-07 (SRQ-RAT-143). It is built since 2026-12-09: the rules live in `src/core/input-patterns.ts`, and TST-RAT-143 keeps them in one place.

## How a value is checked

- The check runs on every new call; records that are already stored are not checked again.
- Only spaces around a value are removed before the check; nothing else is repaired.
- A call with one value that breaks a rule is refused whole: nothing of it is recorded.
- Each refusal is logged with cmon-logging, with the field and the rule.
- Each rule is defined once in the tool's code; its schemas and its service use that one definition.

## Fields

| Field | Taken by | Rule | Example | State |
|---|---|---|---|---|
| `requests[].requirements[]` | `read_request`, `request reading` | matches `^(PRQ|UC|SRQ)-[A-Z]{2,3}-[0-9]{3}$`, and its middle part is the prefix of a project that reqcoon registers | `SRQ-RAT-140` | implemented |
| `requests[].title` | `read_request`, `request reading` | at most 65 characters | `Add native JSON elements to Reqcoon` | implemented |
| `requests[].requested-action` | `read_request`, `request reading` | required non-empty string naming the concrete action requested for this deliverable | `Add GET /health endpoint` | implemented |
| `requests[].expected-result` | `read_request`, `request reading` | required non-empty string naming the verifiable outcome that holds when done | `GET /health returns 200 OK` | implemented |
| `reading` (top-level keys) | `read_request`, `request reading` | only recognized reading keys are allowed (`session`, `prompt`, `facts`, `self-disclosure`, `mood`, `chat`, `requests`, `decisions`); unknown or quote-wrapped keys are refused | `{"facts": "...", "requests": [...]}` | implemented |
| `self-disclosure` | `read_request`, `request reading` | refused when the governing message has origin `program` or when filled with pure filler (`None.`, `N/A`, `Nothing revealed`); allowed on origins `user`, `unknown`, and origin-less messages | `Simon prioritizes strict isolation around parallel live sessions.` | implemented |
| `mood` | `read_request`, `request reading` | list of `{"target", "sentiment"}` objects; refused when the governing message has origin `program`; each `target` must be non-empty, and each `sentiment` must be an observed attitude/feeling label (never filler like `neutral`/`none` and never a desire/action phrase like `wants ...`/`needs ...`) | `[{"target": "repeated hook blocks", "sentiment": "frustrated but constructive"}]` | implemented |
| `reading` (cross-ear duplication) | `read_request`, `request reading` | each four-ears field must hold distinct information; identical normalized text copied across `facts`, `self-disclosure`, `requested-action`, `expected-result`, or `higher-goal` is refused | `{"facts": "CI fails after hook change.", "requests": [{"requested-action": "Reorder hooks", "expected-result": "CI passes with 0 failures"}]}` | implemented |
| `requests[]` (entry keys) | `read_request`, `request reading` | only recognized request keys are allowed (`title`, `requested-action`, `expected-result`, `higher-goal`, `continues`, `taskId`, `incidentId`, `requirements`, `concepts`, `ambiguity`); unknown or quote-wrapped keys are refused | `{"title": "Add health endpoint", "requested-action": "Add GET /health", "expected-result": "GET /health returns 200"}` | implemented |
| `chain` | `create_task`, `update_task`, `task create`, `task update` | matches `^[a-z0-9]+([.-][a-z0-9]+)*$` | `rattorney-cli` | implemented |
| `tags[]` / `addTags[]` / `removeTags[]` | `create_task`, `update_task`, `report_incident`, `update_incident`, `add_memory`, `task create`, `task update`, `incident open`, `incident update`, `memory add` | each tag matches `^[a-z0-9]+([._:/-][a-z0-9]+)*$` and is at most 64 characters (surrounding spaces trimmed, duplicates collapsed preserving order; legacy stored memories stay readable on read/filter/search; replace `tags` and incremental `addTags`/`removeTags` cannot be combined in one update) | `area:ui` | implemented |
| `body` | `create_task`, `update_task`, `task create`, `task update` | holds no Markdown checkbox (`- [ ]` or `- [x]` at the start of a line); a check is given with `--verify` | `Read the archive of one successful run.` | implemented |
| `handoff` | `create_task`, `update_task`, `release_task`, `task create`, `task update`, `task handoff`, `/supervise/tasks` | object with only recognized keys (`to`, `summary`, `host`, `after`); `to` is `agent` or `human`; `summary` is a non-empty string of at most 240 characters (trimmed); optional `host` is a non-empty string of at most 64 characters without whitespace (trimmed); optional `after` is a valid ISO-8601 calendar date (`YYYY-MM-DD`, interpreted as `00:00:00.000Z`) or a timezone-qualified ISO-8601 timestamp (`Z` or `±HH:MM`); `null` clears on update | `{"to":"agent","host":"workstation-b","after":"2026-12-29T22:22:18Z","summary":"Verify 24h check history on build-host and close."}` | implemented |
