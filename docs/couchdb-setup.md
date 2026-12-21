# The store of the agent's records

The records of the agent's sessions live in **Apache CouchDB**, and CouchDB lives on the
**board**. The workstation holds no database of its own: its client talks to the
`rattorney` service on the board, and the service is the only one that speaks to the
database.

Five databases hold the records:

| Database | What it holds |
| --- | --- |
| `rattorney_requests` | the readings of the messages and their state |
| `rattorney_approvals` | the approval tokens and the ledger of approved commits |
| `rattorney_tasks` | the tasks of the chains, with their checklist |
| `rattorney_incidents` | the incidents and their root causes |
| `rattorney_memories` | the shared memory of the sessions |

No custom daemon is required on the workstation: the CLI and the harness adapters speak
HTTP+JSON to the service with Node's native `fetch`.

## 1. The stack on the board

The `rattorney-stack` of the board repository (`simon/simon-odroid-docker`) holds both
halves:

- `couchdb` - CouchDB 3.5.3, pinned by digest, on the stack's private network. It has
  **no published port**: neither the host, nor the LAN, nor the VPN can reach it.
- `rattorney` - the service, pinned by digest, published on the loopback and on the VPN
  address only. It carries the API token and speaks to the database over the private
  network.

The board's OpenCode instance reaches the service on `http://127.0.0.1:8787`. The
workstations reach it by their own route:

| Host | Route | Address |
|---|---|---|
| the board's own OpenCode instance | the loopback of the board | `http://127.0.0.1:8787` |
| a workstation with a VPN peer (for example WireGuard) | the tunnel of its peer | `http://<board-vpn-address>:8787` |

A workstation that holds its own VPN peer reaches the rattorney service directly at
`http://<board-vpn-address>:8787`, the address of the board inside the tunnel, without needing a
persistent `ssh -N -f -L` port-forward tunnel.

If a machine without a WireGuard peer needs temporary access on the LAN, it can still forward the
board's loopback over SSH:

```bash
ssh -N -f -L 127.0.0.1:8787:127.0.0.1:8787 <user>@<board-lan-address>
```

## 2. The client configuration (`~/.config/rattorney/config.json`)

```json
{
  "store": {
    "backend": "remote",
    "remote_url": "http://<board-vpn-address>:8787",
    "api_token": "<the token of the board's service>",
    "timeout_ms": 5000
  }
}
```

Workstations with a VPN peer use `remote_url = "http://<board-vpn-address>:8787"`; the board's own
instance (or a temporary SSH tunnel) uses
`http://127.0.0.1:8787`.

The client carries **no database credential** - it never speaks to the database. The token
is a credential of the service: it lives in the secrets store
(`02_configs/secrets/board/configs/rattorney-stack/.env`) and in the board's
`/etc/opencode-web.env`, never in a repository.

Environment variable overrides (useful for CI or isolated tests):

- `RATTORNEY_STORE_BACKEND` - `couchdb` (the database itself) or `remote` (the service)
- `RATTORNEY_REMOTE_URL`, `RATTORNEY_API_TOKEN` - the service's address and token
- `RATTORNEY_COUCHDB_URL`, `RATTORNEY_COUCHDB_USER`, `RATTORNEY_COUCHDB_PASSWORD` - the
  database, for a client that speaks to it directly (the service on the board does)
- `RATTORNEY_REQUESTS_DB`, `RATTORNEY_APPROVALS_DB`, `RATTORNEY_TASKS_DB`,
  `RATTORNEY_INCIDENTS_DB`, `RATTORNEY_MEMORIES_DB` - the names of the databases
- `RATTORNEY_STORE_TIMEOUT_MS`

## 3. The local store was removed on 2026-11-29

The workstation ran its own CouchDB until 2026-11-29. The records were migrated to the board
first, and the migration was proven: every document id the local store held is on the board
(0 missing in all five databases). After the cut-over the installation was removed completely -
the `couchdb` package with its tree under `/opt/couchdb`, the systemd unit, the SysV script
with its `rc*.d` links, the data under `/var/lib/couchdb`, the log, the retired credential files
and the system account. The workstation holds no database of its own and has no way to bring
one back.

Nothing on the workstation needs a database credential: the client carries only the token of
the board's service, and the service is the only one that speaks to the database.

## 4. The logical export and its proof

`scripts/export_verify_couchdb.mjs` exports the five databases, imports them into another
CouchDB and compares the result. The board's own tool is
`tools/export-couchdb-databases.sh` in the board repository.

The comparison uses one canonical form, so that two databases holding the same records
produce the same numbers:

- the documents are ordered by their id, compared as UTF-8 bytes
- the `_design` documents are left out: their salt belongs to one database instance
- the canonical JSON of a document has sorted keys, no whitespace and no `_rev`
- `docs_sha256` hashes `<id>\n<canonical json>\n` of every document
- `body_sha256` hashes `<body>\n` of every document

## 5. Failure semantics (D14)

- **Git approval gate (`pre-commit`, `pre-merge-commit`, `pre-push`):** **fail-closed** -
  refuses commits and pushes whenever the store cannot be reached. The refusal names the
  unreachable endpoint and the emergency procedure of the board's documentation
  (`docs/board-down.md` in the board repository). **The owner's own commit is the
  exception:** it needs no token - the owner reviews his own work - so it goes through
  with a warning while the store is unreachable. The commit of an agent still fails
  closed: its approval lives in the store, and a gate that cannot read the approval
  cannot know that the work was validated.
- **Request contract & scope checks:** **fail-open with a warning** - logs a clear warning
  and allows work to continue if the store is temporarily offline.
