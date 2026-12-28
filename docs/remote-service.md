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
| `--host` | `RATTORNEY_HOST` | `0.0.0.0` | The address the service binds. |
| `--port` | `RATTORNEY_PORT` | `8787` | The port the service listens on (`0` asks the system for a free one). |
| `--base-path` | `RATTORNEY_BASE_PATH` | `""` | The path the service is mounted under. |

The service starts even when the database is not reachable yet: the health probe then reports
the store as not ready, and a database that comes up later is picked up without a restart.
`RATTORNEY_STORE=memory` runs the service on the memory store — a local run or a test.

### The endpoints

| Endpoint | Auth | Answer |
| :--- | :--- | :--- |
| `GET /health` | open | Liveness: `ok`, `service`, `backend`, `uptimeSeconds`, and `store.ok` — without the detail of a failing store. |
| `GET /health/store` | bearer | The full health of the store (`ok`, `backend`, `endpoint`, `detail`); `503` when the store is not ready. |
| `GET /read/ongoing` | bearer | The work that is in flight, reduced by the service (see §1.1). |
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

## 4. The commit gate and the board-down procedure

The commit gate (`pre-commit`, `pre-merge-commit`, `pre-push`) **fails closed** when the store
cannot be reached: a commit whose approval cannot be proven is refused, not waved through. The
refusal names the unreachable endpoint and the emergency procedure:

```
REFUSED by request-contract-attorney (pre-commit, fail-closed)
...
Unreachable endpoint: http://127.0.0.1:8787
...
The emergency procedure: consult your board offline recovery procedure (configurable via RATTORNEY_OFFLINE_PROCEDURE).
```

The procedure itself lives with the board deployment it belongs to (configurable via
`RATTORNEY_OFFLINE_PROCEDURE`). It states the steps, the limits of the
bypass and the way back to the normal path. The request-contract and scope checks keep their
own rule: they fail **open with a warning**, because they do not guard a publication.

## 5. Where the code lives

| Concern | File |
| :--- | :--- |
| The service (routing, authentication, limits) | `src/adapters/http-server.ts` |
| The operations and their errors | `src/adapters/store-rpc.ts`, `src/store/remote-protocol.ts` |
| The reduction of the records for the read-only access | `src/core/ongoing-view.ts` |
| The client | `src/store/remote.ts` |
| The configuration (`backend`, `remote_url`, `api_token`) | `src/charter/types.ts`, `src/charter/manager.ts` |
| The command | `src/cli/serve-command.ts` (`rattorney serve`) |
| The fail-closed gate | `src/hooks/git.ts` |
| The tests | `test/remote.test.ts`, `test/message-view.test.ts`, `test/read-only-gate.test.ts` |
