The repair of an incident is a task: create it, then link it with
`rattorney incident update <id> --link-task <taskId>` (`remediationTaskIds` of the incident).
Resolving an incident (`--status resolved`) while linked remediation tasks remain `open`, `ongoing`,
or `blocked` emits a non-blocking warning listing each unfinished task and its
`rattorney task close <shortId>` way-out.
