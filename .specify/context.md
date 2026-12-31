---
title: "Context specification — rattorney"
sidebar_position: 9
description: "The context sections and the landmarks that rattorney writes into the context."
draft_state: reviewed
reviewed_by: The developer
reviewed: 2026-12-07
---

# Context specification — rattorney

The marks are written as SRQ-HRN-101 states.

rattorney emits only the kinds used by the area and section rules in `../squirrelevant/src/rules.ts` (relative to the project root). TST-HRN-100 checks this page against command output.

## Context sections

| Kind | Written with | Origin | State |
|---|---|---|---|
| `rattorney.task` | `task create`, `task show`, `task edit`, `task plan`, `task update`, `create_task`, `get_task`, `update_task` | the task | implemented |

## Landmarks

| Kind | Point | Origin | Place in the output | Refers to | State |
|---|---|---|---|---|---|
| `rattorney.message` | the rattorney reading of a message | the message | first in the output of the rattorney reading | – | implemented |
| `rattorney.decision` | a decision that rattorney records on a request | the request | in the output that records the decision: after the landmark of the message; first in the output of `request close` and of the hook `post-commit` | – | implemented |
| `rattorney.request` | a request that the rattorney reading raises | the request | after the landmarks of the decisions | the landmark of the kind `rattorney.request` of the request that it continues | implemented |
| `rattorney.question` | a question | the request | first in the output | – | implemented |
| `rattorney.validation` | the validation | the request | first in the output | – | implemented |
| `rattorney.commit` | the commit | the request | first in the output | – | implemented |
