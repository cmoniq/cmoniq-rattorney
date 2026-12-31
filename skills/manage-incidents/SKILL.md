---
name: "manage-incidents"
description: "Open a rattorney incident with its evidence and move it on until it is resolved. Link the task that repairs it."
license: "Apache-2.0"
---

# The incidents

## The commands

An incident is a problem under investigation. Open it with the evidence you saw, and move it on as the
investigation goes:

```bash
rattorney incident open --project <id> --title "<title>" --severity low|medium|high|critical [--evidence "<the log line>"] [--tags <t1,t2>]
rattorney incident list [--project <id>] [--status <...>] [--tags <t1,t2>] [--triage]
rattorney incident show <id>
rattorney incident update <id> [--status investigating|mitigated|resolved] [--evidence "..."] [--root-cause "..."] [--link-task <taskId>] [--tags <t1,t2> | --clear-tags | --add-tag <t> --remove-tag <t>]
```

Record the root cause before an incident is resolved.

## The repair

The repair of an incident is a task: create it, then link it with
`rattorney incident update <id> --link-task <taskId>` (`remediationTaskIds` of the incident).
Resolving an incident (`--status resolved`) while linked remediation tasks remain `open`, `ongoing`,
or `blocked` emits a non-blocking warning listing each unfinished task and its
`rattorney task close <shortId>` way-out.

## Where the records live

The records live in the local database of this machine (`store.backend` is `local`). Nothing waits
for a network, and nothing is shared with another machine.
