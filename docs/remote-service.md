# The Remote Service and the Remote Store

`rattorney` can run as an authenticated HTTP service in front of its database. The service
holds the database credentials; the clients (a workstation agent, a CLI, a git hook) hold only
a bearer token. A client therefore needs no CouchDB credentials at all — it cannot read or
write the databases directly, it asks the service.

Two pieces make this work:

| Piece | Where | What it is |
| :--- | :--- | :--- |
| The service | `rattorney serve` (`src/cli/main.ts`, `src/adapters/http-server.ts`) | An HTTP service in front of CouchDB (or the memory store in a test run). |
| The remote store | `RemoteHttpStore` (`src/store/remote.ts`) | The `Store` interface over that service — the client side. |

The error semantics of the store interface survive the hop: a conflict stays a conflict, a
schema mismatch stays a schema mismatch, and everything that cannot be reached is an outage.

## 1. Running the service

```bash
# The service needs an API token — without one no call could be answered.
export RATTORNEY_API_TOKEN="$(openssl rand -hex 32)"

# The store behind the service: local SQLite by default, CouchDB when configured, or memory for a local run.
rattorney serve --host 127.0.0.1 --port 8787
```

| Flag | Environment variable | Default | Meaning |
| :--- | :--- | :--- | :--- |
| `--token` | `RATTORNEY_API_TOKEN` | — (required) | The bearer token every call but the liveness probe has to carry. |
| `--read-token` | `RATTORNEY_READ_TOKEN` | — (optional) | A second, read-only bearer token. It may read the ongoing work and nothing else (see §1.1). Without it the service does not know this access. |
| `--supervise-read-token` | `RATTORNEY_SUPERVISE_READ_TOKEN` | — (optional) | A read-only bearer token for a supervisor: tasks with their texts, incidents and the projects at work (see §1.2). It has to differ from the other tokens. |
| `--supervise-token` | `RATTORNEY_SUPERVISE_TOKEN` | — (optional) | A read+write supervision bearer token for task lifecycle operations, isolated batch marks, and vetoes under `/supervise/*` (see §1.3). It has to differ from the other tokens. |
| `--decide-token` | `RATTORNEY_DECIDE_TOKEN` | — (optional) | A decision bearer token restricted to `/decide/*` for reading named tasks and applying approved decisions idempotently once (see §1.4). It has to differ from the other tokens. |
| `--host` | `RATTORNEY_HOST` | `0.0.0.0` | The address the service binds. |
| `--port` | `RATTORNEY_PORT` | `8787` | The port the service listens on (`0` asks the system for a free one). |
| `--base-path` | `RATTORNEY_BASE_PATH` | `""` | The path the service is mounted under. |
| — | `RATTORNEY_STORE_TIMEOUT_MS` | `5000` | HTTP timeout in milliseconds for requests from the service to its underlying store (such as CouchDB). |

The service starts even when the database is not reachable yet: the health probe then reports
the store as not ready, and a database that comes up later is picked up without a restart.
`RATTORNEY_STORE=memory` runs the service on the memory store — a local run or a test.

### The endpoints

| Endpoint | Auth | Answer |
| :--- | :--- | :--- |
| `GET /health` | open | Liveness: `ok`, `service`, `backend`, `uptimeSeconds`, and `store.ok` — without the detail of a failing store. |
| `GET /health/store` | bearer | The full health of the store (`ok`, `backend`, `endpoint`, `detail`); `503` when the store is not ready. |
| `GET /read/ongoing` | bearer | The work that is in flight, reduced by the service (see §1.1). |
| `GET /supervise/…` | bearer | Tasks, incidents and the projects at work, for a supervisor (see §1.2). |
| `POST`/`PATCH`/`DELETE /supervise/…` | bearer | Task lifecycle mutations, isolated batch marks, and veto recording for `supervise` / `full` (`DELETE .../veto` is `full`-only; see §1.3). |
| `GET`/`POST /decide/…` | bearer | Named-task reads, multi-task staleness checks, and idempotent decision application for `decide` / `full` (see §1.4). |
| `POST /work/tokens`, `/work/tasks/…` | bearer | Run-issued single-task `work` token minting (`full`-only) and bound coding-agent progress routes (see §1.5). |
| `POST /mcp` | bearer | The MCP tools over JSON-RPC 2.0 — the same tools the stdio server offers. A notification answers `204`. |
| `POST /store/<op>` | bearer | One store operation (see below). |

The liveness probe is open on purpose: a load balancer must be able to see the service
without holding a credential. Everything else needs the token of the service as a bearer token in
the authorization header; the token is compared in constant time.

### 1.1 The read-only access

The service can carry a **second** access, a read-only one. It exists for a client that may
show the ongoing work — `reqcoon` — and that must not read anything else.

| Property | Value |
| :--- | :--- |
| The setting | `--read-token` / `RATTORNEY_READ_TOKEN`. Without it the service does not know this access and the endpoint answers `401`. |
| The endpoint it may use | `GET /read/ongoing` — one, and no other. |
| The methods | `GET` only. No write operation exists for this access, and it never reaches the store operations. |
| The refusals | `/mcp`, every `/store/<op>` and `/health/store` answer `403` to this access. A caller without an access answers `401`. A refusal never names an access. |
| The full access | unchanged — it keeps every right it had and may read `/read/ongoing` as well. |
| The change for the existing setups | none. The access is off until it is set. |

The endpoint answers with the work that is in flight, reduced by the service itself
(`src/core/ongoing-view.ts`):

```json
{
  "generatedAt": "2026-11-30T21:14:03.117Z",
  "records": [
    {
      "id": "msg:2026-11-30T20-03-25-347Z:ses_demo",
      "session": "ses_demo",
      "branch": "session/demo",
      "receivedAt": "2026-11-30T20:03:25.347Z",
      "paths": ["08_devOps_projects/reqcoon"],
      "requests": [
        {
          "id": "2026-11-30T20-03-25-347Z_r1",
          "title": "The Cockpit reads the records from the service",
          "phase": "working",
          "requirements": [{ "project": "reqcoon", "prqs": ["PRQ-REQ-001"], "ucs": ["UC-REQ-004"], "srqs": ["SRQ-REQ-062"] }]
        }
      ]
    }
  ]
}
```

The reduction is what makes the access safe: **no text of a message leaves the service**. The
prompt, the answer, the reading beyond the headline, the ambiguity, the question that waits
for an answer, the decision, the validation, the approvals, the memories, the tasks and the
incidents stay where they are. What leaves is an id, a moment, a headline, the phase of the
request and the ids of the requirements it cites. A record whose requests are all concluded
(a decision, or the state `accepted` or `superseded`) is dropped — the endpoint shows the
work in flight, not the archive.

`generatedAt` is the moment the service read the records, so a client can tell a live
reading from an old one.

**The way back to the old version:** the access is a setting, not a change of the service.
Removing `--read-token` (or `RATTORNEY_READ_TOKEN`) from the service takes the read-only
access away, and the service then behaves exactly as it did before: `/read/ongoing` answers
`401`, the full access is untouched, and no client that does not use the access changes.
Nothing else of the service changed, so the rollback is a restart with the old flags.

### 1.2 The read-only access of a supervisor

A supervisor such as `task-supervisor` has to judge tasks without being able to change one. The
token `--supervise-read-token` / `RATTORNEY_SUPERVISE_READ_TOKEN` reads these routes and nothing else:

| Route | Answer |
| :--- | :--- |
| `GET /supervise/tasks` | The unfinished tasks with title, text, checks, tags, blockers, conflicting tasks, claim, notes, veto, external task links, and delivery |
| `GET /supervise/tasks/<id>` | One task, by its full or its short id |
| `GET /supervise/incidents` | The incidents; filters `project`, `status` and `tags` |
| `GET /supervise/workers` | Stored external worker status records enriched with server-computed `ageSeconds` and `stale` (`SRQ-RAT-230`) |
| `GET /supervise/projects/active` | The projects at work with their claims and sessions, and `unassignedSessions` |
| `GET /supervise/overview` | Tasks, incidents and projects at work in one answer |

`/supervise/tasks` takes these filters:

- `project`, `chain`, and `tags` (comma-separated, all of them have to match)
- `status` (comma-separated). Without it, the answer holds only unfinished tasks. Tasks of the chain
  `audit-plans` come only with `chain=audit-plans`.
- `effective` (comma-separated derived `effectiveStatus` buckets: `blocked`, `ongoing`, `open`, `waiting`, `backlog`, `closed`)
- `handoffTo` (`agent` or `human`) and `host` (matches `handoff.host` on general listings; with `ready=1`, keeps tasks with no `handoff.host` or matching `handoff.host`)
- `ready=1` for the tasks that can start now (automatically excludes future `handoff.after`, `handoff.to === "human"`, tasks that are reserved for a session, and tasks with an `ongoing` conflicting task)
- `since=<ISO 8601>` for the tasks updated since that moment, for example
  `?status=resolved&since=2026-12-28T20:00:00Z` for the tasks closed since the last summary

**A project is at work** when a session holds a live claim on one of its open or ongoing tasks, or
when an open request with activity in the last four hours names the project. A session whose request
names neither a task nor a requirement stands in `unassignedSessions`: the service doesn't know its
project, so a reader must not conclude that every other project is idle.

No text of a developer message leaves the service. Every other route, every other method,
`/store/<op>` and `/mcp` answer `403`.

### 1.3 The read+write supervision access (`supervise`)

`--supervise-token` / `RATTORNEY_SUPERVISE_TOKEN` grants all `GET /supervise/*` read routes from §1.2
plus task lifecycle mutations under `/supervise/tasks`:

| Route | Purpose |
| :--- | :--- |
| `POST /supervise/tasks` | Create a task (including open revert tasks and optional `handoff` and `conflictsWith`) |
| `PATCH /supervise/tasks/<id>` | Update allowlisted task fields (including `handoff` or `handoff: null`, and `conflictsWith` with the full ids of the whole set, `[]` to empty it; never clears a veto; `batch: null` clears a batch mark on any task for `full`, and strictly on unclaimed non-audit tasks with `requiresIsolation: true` for `supervise` — `403` on non-isolated/unmarked/`audit-plans`, `409` if actively claimed) |
| `POST /supervise/tasks/<id>/claim` | Claim a non-vetoed task (optional `ignoreHandoff: true`, optional caller `abilityCatalog: { abilities, focusProfiles }` used to evaluate `taskFocus` required capabilities for remote workers when the server holds no local `abilities.json`). A task that is reserved for another session, has an `ongoing` conflicting task, or requires capabilities missing from the evaluated catalog answers `409`; `parallel` is not accepted here, because the user decides about parallel work in a session |
| `POST /supervise/tasks/<id>/renew` | Extend an active claim lease |
| `POST /supervise/tasks/<id>/release` | Release an active claim (optionally recording `handoff`, `note`, and target `status` atomically) |
| `POST /supervise/tasks/<id>/batch` | Mark a non-vetoed task as a batch task; always requires isolation (`requiresIsolation: true`) |
| `POST /supervise/tasks/<id>/notes` | Append a task note (including validated `decision` notes carrying non-empty `approvalId` and 64-char lowercase hex SHA-256 `contentHash`) |
| `PUT /supervise/tasks/<id>/links/<key>` | Idempotently upsert one bounded external task link (`kind`: `pr`\|`review`\|`ci`\|`doc`\|`other`, `label`, `http(s)`-only `url`, optional `state`; max 20 links per task, server-stamped `updatedAt`; `SRQ-RAT-229`) |
| `DELETE /supervise/tasks/<id>/links/<key>` | Remove one external task link by `key` |
| `PUT /supervise/workers/<id>` | Overwrite one generic external worker status heartbeat (`label`, optional `host`, `state`: `running`\|`idle`\|`paused`\|`degraded`, optional `activeTaskId`, `summary`, up to 6 `{ label, value }` `attributes`, optional `http(s)` `url`, optional `staleAfterSeconds` `10..86400`; server-stamped `heartbeatAt`; `SRQ-RAT-230`) |
| `POST /supervise/tasks/<id>/close` | Close a task (`completed`, `dropped`, `declined`, `superseded`) |
| `POST /supervise/tasks/<id>/veto` | Record a developer veto on a waiting, ongoing (even while claimed by another session), or resolved task |
| `POST /supervise/tasks/<id>/delivery/merged` | Record the commits of a merged pull request: `landedCommits` (full SHAs, oldest first) and optionally `landedSha`, the last one |

An answer with a `task` can carry a `warning` beside it: the write is saved, but something is left to
do, for example when a change of `conflictsWith` did not reach one of the other tasks.

A task with a recorded `veto` is excluded from ready-task listings and refused on every claim
(including with the full token) and every batch mark (`409`). Clearing a veto
(`DELETE /supervise/tasks/<id>/veto`) requires the full token (`403` for `supervise`). Recording
incidents (`/supervise/incidents*`), `/decide/*`, `/work/*`, `/tasks/<id>/delivery/merged`,
`/read/ongoing`, `/health/store`, `/store/<op>`, and `/mcp` all answer `403`.

### 1.4 The decision access (`decide`)

`--decide-token` / `RATTORNEY_DECIDE_TOKEN` is restricted strictly to three routes under `/decide/*`:

| Route | Purpose |
| :--- | :--- |
| `GET /decide/tasks/<id>` | Read one named task (optional `?approvalId=...&contentHash=...` reports whether that decision note is already recorded) |
| `POST /decide/tasks/check` | Batch staleness check across named task IDs (`{ "taskIds": [...] }`) in one request |
| `POST /decide/tasks/<id>/apply` | Atomically and idempotently apply one approved decision (`approvalId`, 64-char lowercase hex `contentHash`, `noteText`, and allowlisted `changes`) to that single task |

Allowlisted `changes` are `status` (`backlog`, `open`, `blocked`, `dropped`, `declined`),
`tags`/`addTags`/`removeTags`, isolated `batch` (on non-vetoed tasks only, always enforcing
`requiresIsolation: true`), `body`, and `verification`. Replaying the same `(approvalId, contentHash)`
succeeds idempotently without re-applying changes or duplicating the `decision` note; a matching
`approvalId` with a different `contentHash` answers `409`. Disallowed statuses (`ongoing`, `resolved`),
`claim`, `requestIds`, `delivery`, `veto`, caller-supplied `sessionId`, batch-marking a vetoed task,
second-task targets, and every route outside `/decide/*` answer `403` or `409`.

### 1.5 Run-issued single-task `work` tokens

An orchestrator holding the **full** service token can mint a short-lived `work` token bound to one
active claim `(taskId, sessionId, attempt)` via `POST /work/tokens` (all narrow tokens receive `403`;
unclaimed, closed, vetoed, or session/attempt-mismatched tasks receive `409`):

| Route | Purpose |
| :--- | :--- |
| `GET /work/tasks/<id>` | Read the bound task |
| `POST /work/tasks/<id>/verification` | Update a verification check, accepting an explicit full 40- or 64-character lowercase hex commit SHA revision without requiring a local git checkout on the remote server |
| `POST /work/tasks/<id>/focus-step` | Conclude or skip the active focus step in declared order |
| `POST /work/tasks/<id>/notes` | Append a non-decision note (`handoff`, `problem`, or `info`; `decision` notes and approval metadata receive `403`) |

Every other action, any other task ID, `/supervise/*`, `/decide/*`, `/work/tokens`, `/store/<op>`,
and `/mcp` answer `403`. As soon as the bound claim is released, closed, expires, or is superseded
by a newer lease attempt, the `work` token is revoked immediately and every subsequent request answers
`401` without naming any valid token or scope.

**Client mode (`RATTORNEY_WORK_TOKEN`):** When `RATTORNEY_WORK_TOKEN` and `RATTORNEY_REMOTE_URL` are
set in the environment (as `taskybara`'s isolated coding container injects), both the CLI and stdio
MCP automatically enter single-task work mode targeting `/work/tasks/<id>/*` instead of `/store/*`:

- CLI: `rattorney task show <id> [--md]`, `rattorney task verify <id> ...` (automatically populating
  `revision` from the local clone's `HEAD` when `--status passed` omits `--revision`),
  `rattorney task focus-step <id> ...`, and `rattorney task note <id> --text ... [--kind handoff|problem|info]`.
  All other task subcommands and store-backed command groups fail closed without contacting `/store/*`.
- MCP (`rattorney mcp`): exposes only `get_task` and a narrowed `update_task` (`verification`,
  `focusStep`, non-decision `note`), failing closed on every other tool or field.

### The store operations

`POST /store/<op>` takes the arguments as a JSON object and answers with the result of the
operation. The operations are the methods of the store interface:

`init`, `health`, `putMessage`, `getMessage`, `getMessageWithRev`, `putMessageIfMatch`,
`listMessagesBySession`, `listAllMessages`,
`findMessageByRequestId`, `putApprovalToken`, `getApprovalToken`, `deleteApprovalToken`,
`recordApprovedCommit`, `isCommitApproved`, `isTreeApproved`, `isTreeApprovedAnywhere`,
`listApprovedCommits`,
`putTask`, `getTask`, `listTasks`, `listTaskIds`, `putTaskIfMatch`, `putIncident`, `getIncident`,
`listIncidents`, `putIncidentIfMatch`, `putMemory`, `getMemory`, `listMemories`, `changesSince`.

`listTaskIds` answers with the ids of the tasks alone, without their records: a client that
looks a short task id up does not need the whole task.

`changesSince` is the change feed of a work database: it takes the database (`tasks`,
`incidents` or `memories`) and the cursor the client already holds, and answers with the
changed documents (each with its revision), the tombstones of the deleted documents, and the
cursor of the next pull. Without a cursor the feed starts at the beginning - the whole
database. A service whose store does not know the feed answers `404` (`unknown_op`), and the
client falls back to the full listing.

All five databases travel this way: the request records, the approvals and the commit ledger,
the tasks, the incidents, and the memories.

### The guarded write of a request record

The record of a session is written by every writer of that session - the path of a write call,
the validation, the answer, the state of a request - and those writers can run at the same
time. `getMessageWithRev` answers with the record **and** its revision, and `putMessageIfMatch`
writes the record only when that revision is still the one the writer read: the database
refuses the write otherwise, and the writer merges its change into the fresh record.

`getMessage` keeps the shape it always had - the plain record - so a client of an older
release keeps working against a service of this release. A client of this release asks for
`getMessageWithRev` and falls back to `getMessage` when the service answers that it does not
know the operation; the guarded write falls back to the plain one there, and the writers of a
record are serialised inside the client, so the merge stays whole either way.

## 2. A client that talks to the service

The client needs the address of the service and the token — and nothing else.

In `~/.config/rattorney/config.json`:

```json
{
  "store": {
    "backend": "remote",
    "remote_url": "http://127.0.0.1:8787",
    "api_token": "<the token of the service>"
  }
}
```

Or through the environment:

```bash
export RATTORNEY_STORE_BACKEND=remote
export RATTORNEY_REMOTE_URL=http://127.0.0.1:8787
export RATTORNEY_API_TOKEN=<the token of the service>
```

| Variable | Meaning |
| :--- | :--- |
| `RATTORNEY_STORE_BACKEND` | `local` (default, embedded SQLite), `couchdb`, or `remote` (split workstation storage: local SQLite holds request contracts, approvals, and the commit ledger while shared work items sync with the remote service). An unknown name is refused — a typo must never fall back to another backend and write records into the wrong store. |
| `RATTORNEY_REMOTE_URL` | The address of the service. |
| `RATTORNEY_API_TOKEN` | The bearer token of the service. |

The environment overrides the file. A client in the remote mode needs **no CouchDB URL, no
CouchDB user and no CouchDB password** — the service holds those.

The service mode itself always talks to the database it holds: `backend = "remote"` in the
service is refused, because a service in front of another service would only add a hop.

## 3. What the client sees

| The service answers | The remote store raises |
| :--- | :--- |
| `409` | `ConflictError` — a guarded write (`putTaskIfMatch`, `putIncidentIfMatch`, a second write of a memory) lost the race. |
| `422` | `SchemaVersionError` — the document carries a schema version the service does not accept. |
| `401` / `403` | `StoreAuthError` — the token is wrong; this is a credential problem, not an outage. |
| `503` / `5xx` | `StoreUnavailableError` — the database behind the service is down. |
| no answer (timeout, refused connection) | `StoreUnavailableError` naming the endpoint that could not be reached. |

On every HTTP route (`/supervise/*`, `/decide/*`, `/work/*`, `/read/ongoing`, and `/store/*`), a
`StoreUnavailableError` raised by the underlying store maps to HTTP `503` (`unavailable`) and is
logged via `warn`; unexpected internal errors return HTTP `500` (`internal`) and are also logged
via `warn`.

## 4. The commit gate and the offline recovery procedure

The commit gate (`pre-commit`, `pre-merge-commit`, `pre-push`) **fails closed** when the store
cannot be reached: a commit whose approval cannot be proven is refused, not waved through. The
refusal names the unreachable endpoint and the emergency procedure:

```
REFUSED by request-contract-attorney (pre-commit, fail-closed)
...
Unreachable endpoint: http://127.0.0.1:8787
...
The emergency procedure: consult your remote server offline recovery procedure (configurable via RATTORNEY_OFFLINE_PROCEDURE).
```

The procedure itself lives with the remote server deployment it belongs to (configurable via
`RATTORNEY_OFFLINE_PROCEDURE`). It states the steps, the limits of the
bypass and the way back to the normal path. The request-contract and scope checks keep their
own rule: they fail **open with a warning**, because they do not guard a publication.

## 5. Where the code lives

| Concern | File |
| :--- | :--- |
| The service (routing, authentication, limits) | `src/adapters/http-server.ts`, `src/adapters/http-auth.ts`, `src/adapters/work-token-registry.ts` |
| Narrow token route handlers (`supervise`, `decide`, `work`) | `src/adapters/supervise-routes.ts`, `src/adapters/supervise-write-routes.ts`, `src/adapters/decide-routes.ts`, `src/adapters/work-routes.ts` |
| Single-task `work` token CLI & MCP client | `src/adapters/work-http-client.ts`, `src/adapters/mcp-work-token.ts`, `src/cli/task-work-mode.ts` |
| Veto, decision notes, and atomic decision apply | `src/core/task-veto.ts`, `src/core/task-notes.ts`, `src/core/task-decision.ts` |
| The operations and their errors | `src/adapters/store-rpc.ts`, `src/store/remote-protocol.ts` |
| The reduction of the records for the read-only access | `src/core/ongoing-view.ts` |
| Supervision task and active-project views | `src/core/supervise-view.ts`, `src/core/supervise-active-projects.ts` |
| The client | `src/store/remote.ts` |
| The configuration (`backend`, `remote_url`, `api_token`) | `src/charter/types.ts`, `src/charter/manager.ts` |
| The command | `src/cli/serve-command.ts` (`rattorney serve`) |
| The fail-closed gate | `src/hooks/git.ts` |
| The tests | `test/remote.test.ts`, `test/message-view.test.ts`, `test/read-only-gate.test.ts`, `test/supervise-read.test.ts`, `test/supervise-activity.test.ts`, `test/narrow-tokens-supervise.test.ts`, `test/narrow-tokens-decide-work.test.ts`, `test/work-token-client.test.ts`, `test/land-record-delivery.test.ts` |
