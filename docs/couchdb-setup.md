# Optional CouchDB and Remote Storage

By default, `rattorney` runs locally with an embedded SQLite database
(`~/.local/state/rattorney/rattorney.db`) and requires no server or external database (see
[Quickstart](quickstart.md)).

When you want to share `tasks`, `incidents`, and `memories` across multiple machines, you can run
`rattorney serve` in front of **Apache CouchDB** and configure workstations with
`store.backend = "remote"`. In remote mode (`SplitStore`), each workstation still stores session
request contracts, tree-bound commit approval tokens, and the commit ledger in its own local SQLite
database, while shared work items synchronize through the remote service.

Five databases hold the records when running against CouchDB:

| Database | What it holds |
| --- | --- |
| `rattorney_requests` | Session message readings and request-contract state |
| `rattorney_approvals` | Approval tokens and the ledger of approved commits |
| `rattorney_tasks` | Tasks, dependency chains, and verification checklists |
| `rattorney_incidents` | Incidents and root-cause records |
| `rattorney_memories` | Shared immutable session memories |

No custom client daemon is required on workstations: the CLI and IDE adapters speak HTTP+JSON to
`rattorney serve` using Node's native `fetch`.

## 1. Recommended server topology

Run `couchdb` and `rattorney serve` together on a private network:

- `couchdb` — Apache CouchDB 3.x on a private internal network with **no published host port**, so
  only `rattorney serve` can reach it.
- `rattorney` — `rattorney serve` exposed on loopback or a private tunnel (such as WireGuard or an
  SSH port forward), holding the CouchDB credentials and authenticating clients with bearer tokens
  (see [Remote Service and Remote Store](remote-service.md)).

If a workstation does not have direct tunnel access, it can forward the server's loopback port over
SSH:

```bash
ssh -N -f -L 127.0.0.1:8787:127.0.0.1:8787 <user>@<server-address>
```

## 2. Workstation client configuration (`~/.config/rattorney/config.json`)

```json
{
  "store": {
    "backend": "remote",
    "remote_url": "http://<server-address>:8787",
    "api_token": "<bearer token for rattorney serve>",
    "offline_cache": true,
    "timeout_ms": 5000
  }
}
```

The workstation carries **no CouchDB credentials** — it never connects to CouchDB directly. Keep the
API token in your host secret store or a user-readable environment/config file outside git, never in
a repository.

Environment variable overrides (useful for CI or isolated tests):

- `RATTORNEY_STORE_BACKEND` — `local` (default SQLite), `remote` (split SQLite + remote HTTP
  service), or `couchdb` (direct CouchDB connection, typically used by `rattorney serve` itself)
- `RATTORNEY_REMOTE_URL`, `RATTORNEY_API_TOKEN` — remote service URL and bearer token
- `RATTORNEY_OFFLINE_CACHE` — `true` to enable the local snapshot and outbox for shared work items
- `RATTORNEY_COUCHDB_URL`, `RATTORNEY_COUCHDB_USER`, `RATTORNEY_COUCHDB_PASSWORD` — direct CouchDB
  connection settings for `rattorney serve` or `backend = "couchdb"`
- `RATTORNEY_REQUESTS_DB`, `RATTORNEY_APPROVALS_DB`, `RATTORNEY_TASKS_DB`,
  `RATTORNEY_INCIDENTS_DB`, `RATTORNEY_MEMORIES_DB` — database name overrides
- `RATTORNEY_STORE_TIMEOUT_MS` — HTTP timeout in milliseconds

## 3. Logical export and verification

`scripts/export_verify_couchdb.mjs` exports the five databases, imports them into another CouchDB
instance, and verifies content parity using a canonical representation:

- documents are ordered by id as UTF-8 bytes
- `_design` documents are excluded (instance-specific)
- canonical JSON uses sorted keys, no whitespace, and omits `_rev`
- `docs_sha256` hashes `<id>\n<canonical json>\n` for every document
- `body_sha256` hashes `<body>\n` for every document

## 4. Failure semantics

- **Local SQLite (`SplitStore` local leg):** session request contracts, commit approval tokens, and
  the commit ledger stay local on the workstation. Commits and `rattorney land` never block on
  remote server availability.
- **Git approval gate (`pre-commit`, `pre-merge-commit`, `pre-push`):** **fail-closed** whenever
  the active approval store cannot be read. When an emergency recovery procedure is configured via
  `RATTORNEY_OFFLINE_PROCEDURE`, the refusal points to it.
- **Request contract & scope checks:** **fail-open with a warning** if the store is temporarily
  unavailable, logging a clear warning instead of halting local work.
- **Shared work items (`tasks`, `incidents`, `memories`):** with `store.offline_cache = true`,
  outages degrade cleanly to the local snapshot and durable outbox (see
  [Offline Cache and Sync](offline-mode.md)).
