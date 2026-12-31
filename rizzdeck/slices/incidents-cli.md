An incident is a problem under investigation. Open it with the evidence you saw, and move it on as the
investigation goes:

```bash
rattorney incident open --project <id> --title "<title>" --severity low|medium|high|critical [--evidence "<the log line>"] [--tags <t1,t2>]
rattorney incident list [--project <id>] [--status <...>] [--tags <t1,t2>] [--triage]
rattorney incident show <id>
rattorney incident update <id> [--status investigating|mitigated|resolved] [--evidence "..."] [--root-cause "..."] [--link-task <taskId>] [--tags <t1,t2> | --clear-tags | --add-tag <t> --remove-tag <t>]
```

Record the root cause before an incident is resolved.
