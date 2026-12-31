# Offline Cache and Sync (`SplitStore` + `CachedRemoteStore`)

When `rattorney` runs in its default **local** mode (`store.backend = "local"`), every record lives
in local SQLite and works offline with no extra configuration.

This document describes the optional **offline cache** (`store.offline_cache = true`) used alongside
`store.backend = "remote"` (`SplitStore`), so workstations sharing `tasks`, `incidents`, and
`memories` through `rattorney serve` keep working smoothly when the remote server is temporarily
unreachable.

## 1. Storage split (`SplitStore`)

When `store.backend = "remote"` is configured, `SplitStore` (`src/store/split-store.ts`) separates
records by ownership:

- **Local SQLite (`~/.local/state/rattorney/rattorney.db`):** owns `requests`, tree-bound commit
  `approvals`, and the repository commit ledger unconditionally. Request readings, validations,
  `pre-commit`, `post-commit`, `pre-push`, and `rattorney land` never wait on remote reachability.
- **Remote service + optional offline cache (`CachedRemoteStore`):** owns shared cross-machine work
  items (`tasks`, `incidents`, `memories`).

On any repository with a configured git remote, `rattorney land` serializes landings under
`<git-common-dir>/rattorney-land.lock` and always publishes to the git remote. If the git remote is
unreachable, `rattorney land` refuses cleanly without advancing local `main`; keep commits on the
session branch (or chain follow-up work via `rattorney worktree create <next> --from <branch>`) and
land once online.

## 2. Offline promise (D1) and cache location (D4)

- **Single authority:** the remote server stays the sole source of truth for shared work items. The
  offline cache is never a second master database: it holds a disposable **snapshot** (for reads)
  and a durable **outbox** (for deferred writes).
- **Stale reads are visible:** `rattorney store health`, `rattorney sync`, and the UI Backend panel
  report degraded state, snapshot age, queued write count, and parked conflict count.
- **Cache location:** stored outside repositories under `$XDG_CACHE_HOME/rattorney/` (default
  `~/.cache/rattorney/`), scoped per remote service fingerprint:
  - `snapshots/<service-fingerprint>/snapshot.db` — shared SQLite read snapshot + incremental sync
    cursors (`snapshot_meta`)
  - `snapshots/<service-fingerprint>/outbox/` — shared workstation outbox (one file per record,
    written atomically via temp file + rename)
- **No stored credentials:** the cache holds no server tokens or database credentials; credentials
  are always read from config or environment variables.

## 3. Confirmed outage gating

Before latching offline or writing the machine-wide outage marker, `OutageGate.confirmFailure()`
probes the remote server's `/health` endpoint (`HEALTH_CONFIRM_TIMEOUT_MS = 2000 ms`).

- If `/health` answers healthy, a single transient error does not flip the workstation into offline
  mode.
- Only when `/health` also fails is the workstation marked offline with the failing operation and
  reason (`offlineSince`).
- Once any remote call succeeds while pending writes exist, `CachedRemoteStore` runs a
  single-flight, lockfile-guarded (`snapshots/<service>/.sync.lock`) background `tryAutoSync()` to
  drain the outbox and refresh the snapshot.

## 4. Revision preconditions and client-side conflict parking

Offline writes follow a strict revision precondition — no silent overwrites and no silent field
merges:

- **Precondition:** every queued write carries the remote `_rev` it was based on (or `"new"` for
  records created offline). A missing revision never overwrites an existing remote record.
- **One outbox file per record:** multiple offline edits to the same record update `latest` in its
  single outbox file while preserving the original `base` revision. During replay, the sent copy is
  recorded as `sent` so concurrent edits made mid-sync or lost HTTP responses do not cause false
  conflicts.
- **Replay outcomes:**
  - **Written:** remote revision matches `base` — write lands and leaves the outbox.
  - **Already applied:** remote revision moved, but the remote document is identical to what the
    client sent (e.g. a dropped response on an earlier replay) — entry is marked applied.
  - **Parked:** remote revision moved and contents differ — the client parks the refused version in
    the local outbox entry alongside the remote server's current version, revision, reason,
    timestamp, and session. The remote server's record stays untouched.
- **Per-database rules:**
  - `tasks` and `incidents`: guarded by `_rev` (`putTaskIfMatch`, `putIncidentIfMatch`). Offline
    queues never hold active leases across reconnect; re-claim live after sync if needed.
  - `memories`: create-only (identical body is treated as already applied; differing body with the
    same id is parked).

## 5. Resolving conflicts and syncing

```bash
rattorney store health                                       # show topology, cache age, queued & parked counts
rattorney sync [--dry-run] [--as-json]                       # pull incremental changes and replay outbox
rattorney conflict list [--as-json]                          # inspect parked conflicts
rattorney conflict resolve --id <db/document> --keep remote  # keep the remote server's version
rattorney conflict resolve --id <db/document> --keep local   # apply the local version against current remote rev
```

Both `--keep remote|local` (preferred) and legacy `--keep board|client` aliases are accepted.
Parked conflicts can also be resolved directly in `rattorney ui` under **Overview → Needs you now**
and **Sync → Storage Backends** via 1-click **Keep remote** / **Keep local** actions.

## 6. Incremental sync (`changesSince`)

To avoid transferring full databases on every sync, `pullSnapshot()` calls the remote service's
`changesSince` operation (`_changes?since=<seq>&include_docs=true` on CouchDB):

- The first pull on a cold cache fetches the full feed and records each database's cursor in
  `snapshot_meta` inside the same SQLite transaction as the documents.
- Subsequent pulls fetch only changed documents (with `_rev`) and deletion tombstones since the
  saved cursor.
- If an older remote service answers `404` (`unknown_op`), or if a feed entry is malformed, the
  client falls back cleanly to full listing (`listTasks`, `listIncidents`, `listMemories`) and
  computes deletions by comparing document IDs.
