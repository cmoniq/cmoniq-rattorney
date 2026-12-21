# The refusal rate of the input rules

SRQ-RAT-143, step 8 of the task. The number answers one question: how often did OpenCode's schema
validation refuse a call to a rattorney tool before the input rules were built?

## What is counted

- **Unit:** one call of a rattorney tool inside OpenCode, from the OpenCode session store.
- **Refusal:** the schema validation of OpenCode refused the call — the tool part carries
  `state.status = "error"`, `state.error.type = "tool.execution"` and the message starts with
  `Invalid arguments for tool`.
- **Rate:** refusals per 100 calls of rattorney tools.

A refusal of a *permission* (`permission.rejected`) and a failure of the *provider* are not
refusals of the schema and are not counted; they are reported separately.

## The source

The session store of OpenCode, read-only:

```
~/.local/share/opencode/opencode.db
```

The table `session_part` holds the tool parts. The tool name is in `data->>'$.name'`, the state in
`data->>'$.state'`, and the time in the column `time_created` (epoch milliseconds, UTC).

The older table `part` ends at `1793091584598` (2026-10-21) and holds nothing of the measured
window, so the measurement reads `session_part`.

## The 7 days before the change

**Window:** 2026-12-02T00:00:00Z → 2026-12-09T00:00:00Z (the seven days before the change; the
measurement was taken on 2026-12-09, before anything was changed).

| | |
|---|---|
| Calls of rattorney tools | 2033 |
| Refusals of the schema validation | 17 |
| **Rate** | **0.84 per 100 calls** |

Per tool:

| Tool | Calls | Refusals |
|---|---|---|
| `read_request` | 407 | 9 |
| `update_task` | 441 | 7 |
| `validate_request` | 365 | 1 |
| all other rattorney tools | 820 | 0 |

The fields the refusals named:

| Field named in the refusal | Times |
|---|---|
| `requests[].requirements[0]` | 5 |
| `requests[].requirements[1].project` | 5 |
| `requests[].requirements[2].project` | 5 |
| `facts` | 4 |
| `note` | 3 |
| `requests[1].requirements[0]` | 2 |
| `status` | 2 |
| `requests[0].requirements[3].project` | 1 |
| `requests[0].requirements[3]` | 1 |
| `verdict` | 1 |
| `verification.status` | 1 |
| `verification` | 1 |

Ten of the seventeen refusals are the requirement reference — either the id itself or the `project`
of a requirement. That is the row that changed the most in the input specification: the ids are now
plain strings and the project is derived from the prefix of the id.

Other errors in the window, not counted: 11 `permission.rejected`, 1 `provider.internal`.

## How to measure the 7 days after

The same query, with the window moved to 2026-12-09 → 2026-12-16. The store grows while it is
read, so the copy is made first:

```bash
cp ~/.local/share/opencode/opencode.db /tmp/opencode/oc.db
```

```bash
python3 - <<'EOF'
import sqlite3, json, datetime, collections
c = sqlite3.connect('file:/tmp/opencode/oc.db?mode=ro', uri=True)

def window(a, b):
    lo = int(datetime.datetime.fromisoformat(a).replace(tzinfo=datetime.timezone.utc).timestamp() * 1000)
    hi = int(datetime.datetime.fromisoformat(b).replace(tzinfo=datetime.timezone.utc).timestamp() * 1000)
    return lo, hi

RATTORNEY_TOOLS = {
    "read_request", "clarify_request", "validate_request", "list_session_requests",
    "get_request_thread", "list_open_requests", "close_requests", "list_tasks",
    "list_ready_tasks", "get_task", "get_task_history", "list_incidents", "create_task",
    "claim_task", "release_task", "update_task", "close_task", "report_incident",
    "update_incident",
}

lo, hi = window("2026-12-09T00:00:00", "2026-12-16T00:00:00")
calls = 0
refusals = collections.Counter()
fields = collections.Counter()
for (data,) in c.execute(
    "select data from session_part where type='tool' and time_created between ? and ?", (lo, hi)
):
    try:
        part = json.loads(data)
    except Exception:
        continue
    name = part.get("name")
    if name not in RATTORNEY_TOOLS:
        continue
    calls += 1
    state = part.get("state") or {}
    if state.get("status") != "error":
        continue
    error = state.get("error") or {}
    message = str(error.get("message") or "")
    if error.get("type") == "tool.execution" and message.startswith("Invalid arguments for tool"):
        refusals[name] += 1
        for line in message.splitlines():
            if line.startswith("- ") and ": " in line:
                fields[line[2:].split(":")[0]] += 1
total = sum(refusals.values())
print("calls:", calls, "refusals:", total,
      "rate per 100:", round(total * 100 / calls, 2) if calls else 0)
print("per tool:", refusals.most_common())
print("fields:", fields.most_common())
EOF
```

The number to expect: the schema refusals of the three rules of `.specify/input.md` fall to zero,
because the schema now carries the rules themselves (`pattern` / `maxLength` from
`src/core/input-patterns.ts`) and refuses the same values earlier, with the same reason. What
remains are the refusals of the other fields — the shape errors that no rule of the input
specification covers.
