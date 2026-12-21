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
| `chain` | `create_task`, `update_task`, `task create`, `task update` | matches `^[a-z0-9]+([.-][a-z0-9]+)*$` | `rattorney-cli` | implemented |
| `body` | `create_task`, `update_task`, `task create`, `task update` | holds no Markdown checkbox (`- [ ]` or `- [x]` at the start of a line); a check is given with `--verify` | `Read the archive of one successful run.` | implemented |
