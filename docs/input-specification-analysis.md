# Analysis — is the linked id looked up today?

SRQ-RAT-143, step 7 of the task. The question is whether `continues`, `taskId`, `incidentId` and the
`project` of a task are looked up today — that is, whether a value that names something is checked
against the thing it names. The answer decides whether a gap belongs in `.specify/input.md` as a
new rule.

This note reports; it changes no code.

## `continues` — looked up, but the id is not validated

| | |
|---|---|
| Looked up? | Yes |
| Refused when the target does not exist? | No |
| Where | `src/core/request-lifecycle.ts:156` calls `requestLandmarkFields(...)`; `src/core/request-landmarks.ts:11-22` calls `find(id)`, which is `this.store.findMessageByRequestId(id)` |

The lookup exists to copy the landmark of the continued request into the new request. It is
best-effort: `continuesLandmarkOf` returns `undefined` when no record holds that request id, and the
new request then carries its own landmark only.

The id itself is stored as it was given (`{ continues: id }` in `requestLandmarkFields`), and a
`continues` id that names nothing is accepted. The reading is not refused.

**Gap.** A request can claim to continue a request that does not exist. The thread of the session
then has a link into the void. Proposed rule for `input.md`: `requests[].continues` names a request
id that exists in the store.

## `taskId` — looked up, but a missing task is not refused

| | |
|---|---|
| Looked up? | Yes |
| Refused when the task does not exist? | No |
| Where | `src/core/work-link.ts:176-182` in `WorkLinker.resolve` — `task = await this.getTask(taskId)` |

The lookup decides two things: whether the requirements of the task are inherited, and which task
the back-links are written to. Both are silent when the task is not there.

The id is stored as it was given (`link.taskId = taskId`, `src/core/work-link.ts:196`) even when the
lookup returned nothing. The reading is not refused. The back-link write is also best-effort:
`appendTaskValue` (`src/core/work-link.ts:279-296`) returns without a write when the task is not
there, and swallows the error of a failed write — a lost back-link, not a broken contract.

**Gap.** A reading can name a task that does not exist; the link is stored and never resolves.
Proposed rule for `input.md`: `requests[].taskId` names a task that exists.

## `incidentId` — not looked up at read time

| | |
|---|---|
| Looked up at read time? | No |
| Refused when the incident does not exist? | No |
| Where | `src/core/work-link.ts:197-198` — the id is trimmed and stored |

The incident id is only trimmed and copied onto the link. Nothing asks the store whether that
incident exists while the reading is recorded.

The lookup happens later, and only when something is written back: `appendIncidentValue`
(`src/core/work-link.ts:299-314`) fetches the incident, and returns without a write when it is not
there. The catch swallows the error of a failed write.

**Gap.** A reading can name an incident that does not exist, and nothing tells the agent. Proposed
rule for `input.md`: `requests[].incidentId` names an incident that exists.

## `project` of a task — checked for emptiness only

| | |
|---|---|
| Checked for emptiness? | Yes |
| Checked against the registered projects? | No |
| Where | `src/core/work-engine.ts:211-222` in `updateTask`; the same check stands in `createTask` |

A task without a project belongs to nothing: the queue of a project would never show it, and the
requirement search of that project would not govern it. So an empty project is refused.

The name of the project itself is not checked. `rattorney` never asks the reqcoon manifests which
projects exist. A task can carry `project = "attorney"` and it is stored as it was given.

The requirement ids of the input specification do carry this check — that is the rule of
`requests[].requirements[]`, whose middle part must be the prefix of a registered project. The
project of a task has no such rule.

**Gap.** A task can belong to a project that does not exist. Proposed rule for `input.md`: the
`project` of a task names a project that reqcoon registers.

## Summary

| Field | Looked up today? | Refused when the target is missing? | Rule proposed for `input.md` |
|---|---|---|---|
| `requests[].requirements[]` | Yes — the prefix must be a registered project | Yes | built (SRQ-RAT-143) |
| `requests[].title` | n/a — a length rule | Yes | built (SRQ-RAT-143) |
| `chain` | n/a — a shape rule | Yes | built (SRQ-RAT-143) |
| `requests[].continues` | Yes, for the landmark | No | yes |
| `requests[].taskId` | Yes, for the inheritance and the back-links | No | yes |
| `requests[].incidentId` | No, at read time | No | yes |
| `project` of a task | No (only emptiness) | n/a | yes |

The four proposed rows are the maintainer's decision: this note reports the gap and does not build it.
