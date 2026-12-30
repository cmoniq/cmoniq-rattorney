# The offline mode: the promise, the gate, the precondition, the cache

**Status:** decision record of step S0 (2026-11-29) - **ratified on 2026-11-29**: D2 stands
as written (see §9) - **the conflict rules were reshaped the same day: the
whole record with a revision precondition, the refused version parked in a sibling conflict
document, no merge yet (§10)** - **two corrections approved on 2026-11-29: one outbox file
per record (§10.7) and a shared snapshot (§4)** - **implemented on 2026-12-02:
the park lives in the client, the board is not changed and not redeployed (§11)** - **updated on
2026-12-22: `SplitStore` moves session request contracts, approval tokens, and
the commit ledger permanently to local SQLite, restricts offline cache/outbox strictly to shared
work items (`tasks`, `incidents`, `memories`), retires `rattorney land --local` on remote-tracked
repos, and serializes parallel landings under `rattorney-land.lock` (§14)**.
**Scope:** the offline local cache and the deferred sync of the five databases
(`rattorney_requests`, `rattorney_approvals`, `rattorney_tasks`, `rattorney_incidents`,
`rattorney_memories`) - the task `task:2026-11-28-add-offline-local-cache-deferred-sync-for-all-5-rattorney-dbs`.

## 0. The problem in one paragraph

The board is the only authority for the records. When it cannot be reached, the request contract
fails open (the reading is dropped with a warning) and the commit gate fails closed (the commit is
refused). The offline mode gives the workstation a cache to read from and a queue to write into, so
that a session keeps working through an outage. The price is a promise that has to be stated
exactly, because a cache is a copy of the records - and a second copy of the records is what the
board-down procedure has always refused.

## 1. D1 - The offline promise

- The board’s service stays the only authority. The cache is never a store of record: it holds a
  **snapshot** (what to read) and an **outbox** (what to write later) and nothing else.
- Every read served from the cache is marked stale: the health and the status output name the age
  of the snapshot and the number of pending writes. A session that reads a cached document knows
  that it reads a document as of a moment in the past.
- The snapshot is disposable: it can be deleted and rebuilt by a full pull. The outbox is durable:
  it survives a crash and is never dropped without a recorded reason.
- The board’s backup and the drill remain the only backup of the records. The cache is not backed
  up; it is rebuilt.
- **Rejected:** a full replica with the board’s copy written back wholesale (the write-back would
  overwrite the changes of the other sessions and destroy the concurrency the revisions guard); a
  two-master arrangement in which the board and the cache both accept writes (“a second store
  splits the records in two” - the board-down procedure); an encrypted archive of the records on
  the workstation (it would carry the records off the board and need a protection of its own).

## 2. D2 - The commit gate when the board is unreachable

- **Default (no `offline_cache = true`):** unchanged. The gate fails closed, the request contract
  fails open with a warning. Nothing about the failure semantics moves.
- **With `offline_cache = true`, set explicitly in `~/.config/rattorney/config.json`:**
  - the gate may approve a commit against a *local* approval record, and the commit may be made
    locally;
  - the approval is queued in the outbox and replayed to the board;
  - **the push stays fail-closed until the ledger entry is on the board.** The offline mode buys
    local commits, never an unpublished history;
  - the refusal text and `rattorney store health` name the degradation (“approved locally; the
    board does not know this commit yet”);
  - the emergency procedure of `docs/board-down.md` stays as it is.
- **Writes during an outage:** when a saved copy exists, the OpenCode adapter checks each detected
  write against the saved records, with the unsynced changes of its own checkout on top. A blocking
  question therefore still blocks a write, following the same rules as online. The warning names the
  age of the saved records. Changes that other checkouts have not synced are not visible, so this
  check can miss them. When no saved copy exists, the adapter allows the write with a warning, as it
  does today.
- **Rejected:** approving offline without a local record (the approval would be an unverifiable
  claim); allowing the push with a local ledger (the ledger would become optional and the process
  would lose its anchor); keeping the gate fail-closed in the offline mode as well (a legitimate
  variant, rejected by the ratification of 2026-11-29 - it would limit the offline mode to reading
  and to the request contract).

## 3. D3 - The write discipline (the precondition and the parked version)

- **Every write carries the revision it was based on.** The payload is the whole record; the design
  does not lean on the "fact" portion of the message, and the state machine of the core does not
  change (§10.1).
- **The board decides.** The revision matches -> the write lands. The revision differs -> the board
  refuses the write and parks the refused version as a sibling conflict document (§10.2, §10.3).
- **The record keeps the board's version and its truthful derived state.** The vocabulary of the
  core does not learn a state, the gate's `GATED_STATES` does not change (§10.3).
- **A conflict is resolved deliberately:** keep the board's version or apply the refused version.
  Nothing is merged, nothing is overwritten silently (§10.4).
- **A parked validation is a parked approval:** the push waits until the conflict is resolved
  (§10.5).
- The guarded writes (`putTaskIfMatch`, `putIncidentIfMatch`) keep their precondition, a memory is
  create-only, and the ledger entry is idempotent by its id; the rules per database are in §10.6.
- **Rejected:** the three-way merge on the board (the later, measured refinement - §10.9);
  merging the refused version field by field (it would decide silently which of two decisions
  wins); last-writer-wins for every write (it would silently drop the changes of the other
  sessions); resolving a conflict by the newer timestamp (the timestamps come from different
  clocks); a "force" flag that overwrites on demand (it would make the conflict a matter of mood).

## 4. D4 - The cache’s scope, its place and its lifetime

- **Scope of the snapshot:** shared by all checkouts of this user that use the same rattorney
  service. Every session gets a worktree of its own, so a snapshot per checkout would be empty for
  a session that starts during an outage. A pull replaces the snapshot as a whole (a lock and an
  atomic rename), and an older pull never replaces a newer one.
- **Scope of the outbox and the offline approvals:**
  - **Per checkout (canonical git directory):** offline approval tokens (`approvals/`, `pending/`),
    request contract records (`requests`), and commit ledger entries (`approvals`). Two worktrees
    never share an approval token or a session's request outbox.
  - **Per service on this workstation (`snapshots/<fingerprint of the service address>/outbox/`):**
    shared work items (`tasks`, `incidents`, `memories`), one file per record with the board's base
    revision precondition. A session that starts offline in a new worktree immediately sees tasks,
    incidents, and memories created or updated offline by earlier sessions on this workstation.
- **Place:** below `$XDG_CACHE_HOME/rattorney/` (by default
  `~/.cache/rattorney/`): `snapshots/<fingerprint of the service address>/` (shared
  snapshot + shared work-item outbox) and `checkouts/<fingerprint of the canonical git directory>/`
  (per-checkout request/ledger outbox + approval tokens). Only the user can read them.
- **Deleted worktrees do not lose queued writes (updated 2026-12-04 under D62):** `rattorney land`
  removes a worktree immediately after landing offline onto local `main`. Because `rattorney sync`,
  `rattorney store health`, and `rattorney conflict list/resolve` scan the shared outbox and every
  checkout directory under `checkouts/*`, entries queued by a deleted worktree remain visible and
  replay cleanly once the board answers again.
- **Open:** whether a checkout on an isolated branch (`.config/worktree-isolated-branches`) may read
  the shared snapshot. It must not become a way around the isolation. The list is empty today; this
  has to be decided before a branch is added to it.
- **Lifetime:** the snapshot lives until a newer pull replaces it; the outbox lives until the board
  acknowledges every entry. An entry that cannot be replayed - a permanent schema conflict -
  moves into a `rejected` file with its reason; it is never dropped silently. Atomic writes unlink
  their `.tmp-<pid>-*` staging file on error and sweep dead-PID `.tmp-*` siblings while sparing
  live writers.
- The cache holds no credential of the database. The token of the board’s service is read from the
  environment or from the config file, never copied into the cache.
- **Rejected:** one outbox and one set of approvals per machine (the approval token would be shared
  between checkouts and two sessions would fight over it - the incident of 2026-11-29; this does not
  apply to the read-only snapshot); the cache inside the repository (it
  would be committed or ignored by accident, and the records would end up in a git history); the
  cache in the harness’ own state directory (it would mix the cache with the harness’ state and
  make the two impossible to delete apart).

## 5. D5 - What the client needs from the board

- **Nothing new but one field.** The protocol of the service has 27 operations, and the full pull
  of the five databases uses the ones that exist: `listAllMessages`, `listTasks`,
  `listIncidents`, `listMemories` and `listApprovedCommits`.
- **The pull must deliver the revision** of every message document, the way the work documents
  already deliver it (`StoredDoc { value, rev }`): the store keeps it instead of stripping it, the
  protocol carries it in the record, and the client's write sends it back. One field, no new
  operation (§10.1).
- A full read (about 1,900 documents today) is the form of the pull; the deletions are computed by
  the client, which compares the ids of the pull with the ids of the previous snapshot (§10.8).
- A "changes since" operation is a later step - a matter of volume, not of correctness. When it
  comes, the service grows the operation, the image is rebuilt and the board deploys it. **It came
  on 2026-12-26: the service grew the operation `changesSince`, and the client holds the cursor of
  every database (§15).**
- The backup job and the drill of the board do not change: they read the live databases.

## 6. The slices and their acceptance criteria

| Slice | Content | Done when |
|---|---|---|
| **S1** | The read-only cache: the full pull of the five databases with the operations that exist, the revision of every message document delivered with it, the snapshot, the deletions computed by diffing the ids, reads served from the snapshot with the stale marker, `rattorney store health` names the age and the pending count | after one successful pull, an outage leaves every read working and every read marked stale, **also in a session and a worktree that start during the outage**; deleting the cache costs nothing; the revision of every document is in the snapshot |
| **S2** | The outbox: one file per record (its latest content plus the board revision it started from, or "new"; §10.7), the atomic rename, the states `pending`, `parked`, `applied`, `rejected`, the replay in creation order, the failure policy, and the migration tool that the client calls for a legacy record | the writes made during an outage are on the board after the sync - unless the board changed the record, then they are parked, never lost; a second sync changes nothing; a crash in the middle of the replay loses nothing; **several changes of one record never conflict with each other, also when one is made during the sync or when the answer of the board is lost**; the cleanup keeps a worktree with entries that are not `applied` |
| **S3** | The precondition and the park: the store keeps and delivers the revision, the protocol carries it, the engine passes the revision it read, the store refuses on a mismatch, the conflict document holds the refused version, and the resolution is a command of the tool (`rattorney conflict list`, `rattorney conflict resolve --id <id> --keep board\|client`) | a write whose record changed on the board is refused and parked, never merged; the board's version stays and keeps its truthful state; the conflict document holds both versions; the resolution is deliberate, recorded and carried out by the command |
| **S4** | The commit gate: the local approval and the local pending token, the replay in the order conclusion -> ledger entry -> delete the pending file, the refusal text naming the parked conflicts | the gate keeps its fail-closed default; with `offline_cache = true` it approves locally and names the degradation; the push is refused until the ledger entry is on the board; a parked conclusion keeps the push refused; `land` syncs **before** it rebases, because a rebase changes the SHA that the offline approval recorded, and it stops while an entry of the checkout is not `applied`; the live token of an online session is untouched |
| **S5** (later, optional) | The refinements, each measured before it is built: the three-way merge on the board (with the base revision), the “changes since” feed (**built on 2026-12-26, §15**), the migration of the board's own documents | the parked conflicts fall measurably; the feed replaces the full pull without losing a deletion; the board's documents reach the current schema |

## 7. What this decision costs elsewhere

- `docs/board-down.md` (the board repository) says that the approvals are never copied into a local
  database, because “a second store splits the records in two”. The offline mode is such a copy -
  deliberately, with the board as the only authority. The page has to say so in S4, when the mode
  exists; before then it stays true.
- `docs/couchdb-setup.md` §5 (the failure semantics, D14) names the surfaces and their behaviour.
  The offline mode adds a third state to each surface, and the table has to grow with it (S4).
- The requirement set has a row for the offline mode since 2026-12-02 (SRQ-RAT-128 to SRQ-RAT-134).
  SRQ-RAT-003 names a swappable store interface, and the offline mode is a third implementation of it.
  **The wording of the new rows still has to be reviewed by Simon.**
- The conflict documents are documents of the requests database (`conflict:<recordId>:<sessionId>`,
  `type: "conflict"`). The export of the board and the drill carry them, so a parked conflict
  survives a restore like every other document. **Since 2026-12-02 the park lives in the client
  instead (§11), so this point waits for the release of the board.**
- The requirement set has a row for the write discipline of the request records since 2026-12-02
  (SRQ-RAT-131): the precondition of the request records and the parking of the refused version are
  named there.

## 8. The alternatives that were rejected as a whole

- **Do nothing:** the request contract keeps losing the readings of an outage, and a session cannot
  finish its work; the board-down procedure stays the emergency path. This is the status quo, and
  it is coherent - it is the reason the task exists.
- **Make the board reachable from everywhere:** a second route to the board does not remove the
  single point of failure, it adds a path to it. The board stays behind the tunnel.
- **Let the client write to the database directly when the service is down:** the board’s database
  has no published port, and opening one would break the boundary the board’s requirements set (the
  database is not reachable from the LAN or from the VPN).

## 9. The ratified decision

**Ratified by Simon on 2026-11-29: D2 stands as written.** The commit gate may approve a commit
locally when `offline_cache = true` is set explicitly in the configuration, and the push stays
fail-closed until the ledger entry is on the board. The third rejected alternative of §2 - keeping
the gate fail-closed in the offline mode as well - is rejected by this ratification.

The ratification settles the question this record left open; it does not change the slices of §6
or their acceptance criteria. The conflict rules of D3 were reshaped on 2026-11-29
(first "simple first", then the precondition without a reliance on the fact) and now
live in §10; with them, the slices S1 to S4 need **no new operation on the board**.

**The shape of the conflict handling was chosen on 2026-11-29 and is recorded here in full (§10).**
The conflict lives in a sibling conflict document, and the record keeps its truthful derived state;
the handling is the strict revision precondition - the client pushes the whole record plus the
revision it based the write on, and a mismatch means the board refuses the write and parks the
refused version. There is no three-way merge yet: the merge is the later refinement, built when a
measurement says it is needed. The exploration that led to this shape is recorded in the task
`task:2026-11-28-add-offline-local-cache-deferred-sync-for-all-5-rattorney-dbs`.

**The resolution surface was chosen on 2026-11-29: a command of the tool, not a step left to the
session.** `rattorney conflict list` names the parked conflicts, and
`rattorney conflict resolve --id <id> --keep board|client` carries out one of the two deliberate
choices (§10.4). The command is built when S3 is built; until then the plan names it.

**Two corrections were approved on 2026-11-29:** the outbox holds one file per record
instead of one per write, with a rule for new records and for changes during a sync (§10.1, §10.7);
and the checkouts that use the same service share the read-only snapshot, while the outbox and the
approvals stay separate (§4). The detailed rules for both were worked out afterwards and are open
for review. The other decisions are unchanged.

## 10. The precondition and the parked version (2026-11-29)

Decision of 2026-11-29: the conflict is detected by a **precondition**, not by a comparison
of the "fact" portion of the message. The client pushes the whole record plus the revision it based
the write on; a mismatch means the board refuses the write and parks the refused version in a
sibling conflict document, and the record keeps the board's version and its truthful derived state.
No merge yet - the merge is the later, measured refinement (§10.9). The slices S1 to S4 need **no
new operation on the board**: the pull uses the operations that exist and delivers one more field,
the revision.

| The group of the audit | The rule that closes it |
|---|---|
| **G1** the requests database | §10.1 - §10.3: the revision precondition; the board refuses and parks |
| **G2** the offline approval against the live token | §10.5: the approval lives only in the cache; the order conclusion -> ledger entry -> delete the pending file |
| **G3** "already applied" against "changed by someone else" | §10.2: the board's decision has three outcomes - written, already applied, parked |
| **G4** the board's changes during the outage | §10.8: re-write, reject, migrate, diff |
| **G5** the crash windows of the outbox and the replay | §10.7: one file per record, the saved copy of what is being sent, an atomic rename, one entry at a time |
| **G6** the references and the lease | §10.6: the queue never holds a claim, a missing referent is parked |

### 10.1 What the client states (the precondition)

- Every write the client makes carries the revision of the document it based the write on (`_rev`).
- A record that was created offline has no revision. Its write says "new" instead: the board creates
  it only when its id does not exist yet. If the id exists, the records decide as in §10.2:
  identical means already applied, different means parked. A missing revision never means
  "overwrite".
- Several offline changes of one record are **one** write (§10.7). It carries the revision of the
  board's record that the first unsynced change started from, not one revision for each change.
- The revision is a property of the write, not of the payload: the payload is the whole record, and
  the design does not lean on the "fact" portion of the message (the reading, the clarification, the
  validation, the response, the decision). The state machine of the core does not change.
- Where the revision comes from: the pull. The store keeps the revision of the message documents
  the way it already keeps it for the work documents (`StoredDoc { value, rev }`); the protocol
  delivers it in the record; the client's write sends it back. One field, no new operation.
- The store's write path for the requests database changes accordingly: today `putMessage` goes
  through `upsert`, which reads the document, takes its revision and overwrites on a 409 - it can
  never refuse. The precondition belongs to the **caller**: the engine passes the revision it read,
  and the store refuses on a mismatch, the shape the work documents already have in
  `putDocIfMatch`. The memory store keeps the parity (SRQ-RAT-003).

### 10.2 What the board does with it

The board compares the revision of the incoming write with the revision it holds. Three outcomes:

| The board's answer | When | What happens |
|---|---|---|
| **written** | the revision matches | the write lands - the normal path, online and offline alike |
| **already applied** (the answer names the board's current revision) | the revision differs, and the record the client pushed is identical to the record the board holds | the write is on the board already: the entry is done, no conflict. This is the case of a replay that was interrupted after the board applied the write |
| **parked** | the revision differs, and the records differ | the board refuses the write and parks the refused version (§10.3) |

- The comparison of the two records is an identity check, not a merge: nothing is combined, and the
  board's version stays untouched.
- **No merge.** The three-way merge (option 2B of the exploration of 2026-11-29) is the later
  refinement (§10.9).
- The online path keeps its behaviour and gains an explicit retry: with the precondition, a write
  whose record changed between the engine's read and the store's write is refused instead of
  silently overwriting the other writer's change; the session re-reads the record and applies its
  change again - the path the engine already takes today (`recordValidation` and its neighbours).
  The offline path cannot do that, because its write is the whole record it based on the old
  revision: it parks.
- The guarded writes of the tasks and the incidents already refuse on a mismatch
  (`putDocIfMatch`), so their behaviour stays as it is.

### 10.3 The conflict document

- The refused version is parked as a **sibling document** of the same database:
  `conflict:<recordId>:<sessionId>`, `type: "conflict"`.
- It holds the refused version (the whole record the client pushed), the revision the client based
  it on, the revision the board holds now, the reason, the timestamp, the session, and the
  resolution (empty until it is resolved).
- The record itself is untouched: it keeps the board's version and its truthful derived state. The
  core vocabulary does not learn a state - the message states stay the eleven of
  `src/core/states.ts`, the request states stay open, accepted, superseded, unconfirmed - and the
  gate's `GATED_STATES` does not change.
- The conflict documents are invisible to the message reads (the selectors use `type: "message"`),
  and visible where the work is: `rattorney store health` and the sync report name the number of
  parked conflicts.

### 10.4 The resolution process

A parked write is never resolved by overwriting silently and never by a merge. Two deliberate
choices, one decision each:

| The choice | What it does | What it costs |
|---|---|---|
| **Keep the board's version** | the conflict document is deleted, the refused write is dropped, the record stays as it is | the intent of the offline session is lost |
| **Apply the refused version** | the client writes its version with the board's *current* revision - so the precondition holds - and the conflict document is deleted | the board's change is overwritten, deliberately and on the record |

- There is no third option under this shape: a record is not merged field by field. What is kept and
  what is dropped is the decision of the session or of Simon, taken with both versions in view -
  the conflict document holds them side by side.
- **The resolution is a command of the tool** (chosen by Simon on 2026-11-29), not a step left to
  the session: `rattorney conflict list` names the parked conflicts, and
  `rattorney conflict resolve --id <id> --keep board|client` carries out one of the two choices
  above. The command names the conflict, both versions and the decision, so the resolution is on the
  record.
- The practical path for a session: read the conflict document, see the version it tried to write,
  read the board's current record, and re-apply the intent deliberately against the fresh record -
  a normal online write with the fresh revision. Under this shape that re-application is the work
  of the session, not of the sync.

### 10.5 A parked validation is a parked approval

- The validation is the approval: `validate_request` is what the commit gate consumes. A validation
  that is parked is not on the board, so the request is not concluded, so the gate has no approval
  and the commit cannot be pushed.
- This is the honest price of the strict precondition. While the offline session is away, the other
  sessions keep working, and they write into the same records (the engine validates, questions and
  closes the requests of other sessions - `findMessageByRequestId` plus `putMessage`), so the base
  of a queued write is systematically stale and many of the queued writes will be parked.
- The order of the replay of an offline approval: **the conclusion, then the ledger entry, then
  the local pending file is deleted.** The conclusion comes first because it can be parked; the
  ledger entry is written only when the conclusion is on the board, so the pre-push gate never sees
  an approval for a request that is still open. Every step is idempotent, so a crash in the middle
  is repaired by the next sync.
- The offline approval lives only in the cache, under its own id
  (`offline-approval:<repoHash>:<requestId>`), and the pending token of the handshake is a local
  file (`offline-pending:<repoHash>`). The board's live approval token (`approval:<repoHash>`) is
  never written by the offline flow, so an online session in the same checkout keeps its approval.
- The tree binding stays the security property: the local approval carries the tree and the paths,
  and the pre-commit hook compares the staged tree with it - the same check the online hook makes.
- The refusal text of the gate and `rattorney store health` name the parked conflicts, so a session
  knows that its commit waits for a conflict, not for the network.

### 10.6 The rules per database

| Database | The precondition today | What a conflict means | What the sync does |
|---|---|---|---|
| **requests** | none: `putMessage` overwrites through `upsert`. The revision has to travel (S3) | the record was changed on the board after the client read it | the whole write is parked as `conflict:<recordId>:<sessionId>`; the record keeps the board's version and its truthful state |
| **tasks, incidents** | the `_rev` precondition exists (`putTaskIfMatch`, `putIncidentIfMatch` -> `putDocIfMatch`) | the claim is exclusive; the lease and the fencing attempt decide who holds it | the refused write is parked. The queue never holds a claim: after the sync the session claims its task again, live, and reports that it was taken over |
| **memories** | create-only: the id may not exist twice (SRQ-RAT-016) | the id exists already | the identical body is *already applied*; a different body is parked with the reason "the memory exists". A memory is never overwritten |
| **approvals** | one token per checkout (`approval:<repoHash>`) | the live token of an online session must not be touched | the offline approval lives only in the cache (`offline-approval:<repoHash>:<requestId>`, `offline-pending:<repoHash>`); the replay writes the conclusion and the ledger entry (`commit:<repoHash>:<sha>`, idempotent by its id) |

- An entry whose referent is missing on the board (the predecessor, the remediation task, the
  superseded memory) is parked with the reason "referent missing".
- An entry whose referent exists but has changed hands is written anyway - a note is information,
  not a claim - and the report names it.

### 10.7 The outbox and the replay

- **One file per record**, in the outbox of the checkout, written with an **atomic rename** (write
  to a temporary file, rename it) and under a lock: a crash leaves the old or the new complete file,
  never a half one. Another change of the same record replaces the content of its file and keeps
  its place in the order.
- **Why not one file per write:** an agent records a reading and then its validation in the same
  record, and both are based on board revision 1. When the reading lands, the board is at revision
  2, and the validation would be parked although nobody else changed anything. The push would be
  blocked.
- The file holds the latest whole record (`latest`), the revision it started from or "new"
  (`base`), the version that is being sent (`sent`, only during a replay), the state (`pending`,
  `parked`, `applied`, `rejected`), the reason for the parked and the rejected ones, and the
  timestamps.
- **A change during a sync is not lost:**
  1. Before sending, the replay saves a copy of `latest` as `sent`. A new change replaces only
     `latest`, never `sent`.
  2. After "written" or "already applied", `base` becomes the revision that the board named, and
     `sent` is removed. If `latest` is still what was sent, the entry is `applied`. Otherwise it
     stays `pending` and is sent next, with the new `base`.
  3. If the answer is lost, `sent` stays. The next replay sends exactly `sent` again, with the same
     `base`, **before** a newer `latest`. If the board had saved it, the answer is "already applied"
     with its revision, so the newer change does not conflict with the own earlier one. If somebody
     else has changed the record since then, it is parked, as for every real conflict.
  4. When `sent` is parked, the whole entry is parked, and the file keeps `sent` and `latest`. The
     conflict document holds the refused version. A later change only updates `latest` and does not
     start a new attempt. The resolution has to show a newer `latest` as well, and must not drop it
     silently.
- The intent lives in the file and nowhere else - there is no local change to order against the
  queue, so there is no window in which a change exists but is not queued.
- The replay applies one file at a time, in the order in which the records were first changed
  offline. Where one write depends on another, its own rule comes first (§10.5, §10.6).
  Each file's state is rewritten after the attempt, so a crash in the middle leaves the rest
  `pending` and the next sync continues with them.
- The board unreachable -> the sync stops and the entries stay `pending` (nothing is lost). A
  permanent error -> that entry is `rejected` with its reason, the sync continues. A conflict -> that
  entry is `parked`, the sync continues.
- No transaction across the five databases: the entries are independent, and the sync report names
  what is still pending. The drill of the board compares the five databases - it runs when no sync
  is pending.

### 10.8 The board's changes during the outage

- **A document deleted on the board:** the protocol has no delete operation for the requests, the
  tasks, the incidents and the memories (`deleteApprovalToken` is the only one), so a document can
  only vanish through a deliberate act on the board. The sync re-writes it: the memory is re-created
  (`putMemory` creates when the id is free), the task and the incident are re-created when the
  board's answer says "removed before the write landed" (not "created meanwhile"), and a request
  record **cannot** be re-created - the engine has no way to create a record without its prompt -
  so the write is parked with the reason "the record is gone".
- **A schema the client does not know** (422): the entry is `rejected` with the version numbers, and
  the sync continues with the other entries. rattorney provides the migration tool that the client
  calls to bring a legacy document to the current schema (a function in the package, a command for
  the operator); after the migration the entry becomes `pending` again. A document of the board that
  is *newer* than the client cannot be read at all (the schema guard refuses it) - that case needs a
  newer client, and the board's own documents are migrated by a run of the same tool on the board.
- **An operation the board no longer knows** (404, `unknown_op`): the entry is `rejected` with the
  reason; the client needs an update.
- **The pull:** a full read of the five databases, using the operations that exist
  (`listAllMessages`, `listTasks`, `listIncidents`, `listMemories`, `listApprovedCommits`). The
  deletions are computed by the client: the ids of the new pull are compared with the ids of the
  previous snapshot, and the missing ones are dropped from the cache. A "tombstone" is only the note
  "this id is gone"; a full pull does not need one, the diff produces it. A change feed would need
  them - that is a later step. **Since 2026-12-26 the pull of the shared work databases is
  incremental (§15): the client holds the cursor of every database and asks for the changes since
  it, and the tombstone of the feed replaces the diff of the ids.**

### 10.9 What this shape costs

- **The parked validations are the measurement.** They are the burden of this shape: every parked
  validation is a parked approval and a blocked push. The sync report counts them per session and
  per request, and the count is what decides whether the merge is worth building.
- **The online path gets an explicit retry** instead of a silent overwrite: a write whose record
  changed between the read and the write is refused, and the session re-reads and re-applies. The
  window stays the online one (milliseconds); what changes is that the loss becomes visible.
- **The vocabulary is untouched:** no new state, no change to the gate's `GATED_STATES`, no change
  to the state machine of the request contract. The conflict lives in a document of its own.
- **The merge (option 2B) is the later refinement.** It is built only when the measurement says so,
  and it has a price of its own: the base revision has to be retrievable (CouchDB prunes the old
  revisions with compaction, and the merge falls back to parking), and every part of the record needs
  a rule for itself.
- **The requirement row does not exist yet:** nothing in the requirement set names the write
  discipline of the request records, the parking of the refused version or the offline mode (S3).

## 11. The implementation of 2026-12-02: the park lives in the client

**Decision of 2026-12-02:** the park is made by the **client**, not by the board. The board
is not changed and not redeployed; the conflict is kept in the outbox of the checkout, and the
resolution is a command of the tool against that record.

The reason is the boundary of the work: the board is this package, deployed on the remote host. A conflict
document on the board needs new operations there (write, list, delete a conflict document) and a
release of the board - and the board was not to be touched. The decision keeps the promise of the
park and moves its place:

| | The decision of 2026-11-29 (§10.2, §10.3) | The implementation of 2026-12-02 |
|---|---|---|
| Who compares the versions | the board | the client, after the board's refusal |
| Where the refused version waits | a conflict document of the board (`conflict:<recordId>:<sessionId>`) | the outbox entry of the checkout, with both versions |
| Who sees the conflict | every session, and the export and the drill of the board | the checkout that wrote it |
| How it is resolved | `rattorney conflict resolve --id <id> --keep board\|client` against the board | the same command, against the local record |
| What the board needs | a new operation | nothing - the existing `putMessageIfMatch` refuses the mismatch |

What does not change: the **precondition** is strict (§10.1), a missing revision never means
"overwrite", the three outcomes stay (written, already applied, parked), the record keeps the board's
version and its truthful state, and a parked validation is a parked approval - the push stays
fail-closed until the ledger entry is on the board (§10.5).

What is lost, and what it costs: a conflict is not visible to the other sessions of the repository,
and it does not travel with the export and the drill of the board. A parked conflict of another
session therefore has to be resolved by that session, or by a developer who reads its outbox. The
follow-up is the conflict document on the board, with its release, and the client parks into it
instead of into the outbox.

### 11.1 What the client does after the board refuses

1. The replay pushes the write with the revision it started from (`putMessageIfMatch`, without the
   fallback to the unguarded write - a missing revision never means overwrite).
2. The board refuses with a conflict. The client reads the board's current version of the record.
3. The client compares the two versions - an identity check, not a merge:
   - identical -> the write is **already applied**: the answer was lost, not the write. The entry
     leaves the outbox.
   - different -> the write is **parked**: the entry keeps the refused version, the base revision,
     the board's revision, the reason, the time and the session.
4. `rattorney sync` reports the park and `rattorney store health` counts it; `rattorney conflict
   list` shows it and `rattorney conflict resolve --id <id> --keep board|client` decides:
   - `board` drops the refused write - the board's version stands;
   - `client` writes the refused version with the revision the board holds now, so the write lands
     only when nothing changed in the meantime.

## 12. Transparent offline operation and reconnect sync (2026-12-04)

Four refinements complete the day-to-day offline loop so offline sessions behave transparently
without manual toggles or workarounds:

- **Per-worktree locker routing in the OpenCode plugin:** the plugin runs in one server process
  while sessions work in separate worktrees. `session-checkout.ts` + `checkout-context.ts` bind
  each session hook and tool call to the session's resolved worktree locker (`fingerprint(gitDir)`),
  so `validate_request` (plugin) and `pre-commit`/`post-commit` (CLI hooks) always meet in the same
  locker. When OpenCode moves a session between primary checkout and worktree, that session's own
  pending request and ledger entries migrate with it so the conclusion → ledger dependency chain
  stays intact.
- **Shared workstation outbox for work items:** `tasks`, `incidents`, and `memories` queue in
  `snapshots/<service>/outbox/` (one file per record across checkouts, still guarded by the board's
  base revision), so a new offline session immediately sees tasks created or closed offline by
  earlier sessions. Approval tokens, request records, and commit ledger entries stay strictly
  per-checkout under `checkouts/<checkoutKey>/`.
- **Multi-checkout sync and conflict resolution:** `rattorney sync`, `rattorney store health`, and
  `rattorney conflict list/resolve` operate across the shared outbox and every `checkouts/*`
  directory, honoring conclusion → ledger dependencies even across checkouts. Worktrees deleted
  after offline landing (D62) therefore never strand queued writes or parked conflicts.
- **Explicit local landing during outages:** While the remote or board is genuinely unreachable,
  run `rattorney land --local` explicitly so local `main` advances using queued outbox approvals.
  Plain `rattorney land` on a remote-tracked repository refuses unreachable remotes loudly instead
  of silently falling back to local `main` (preventing network-isolated IDE sandboxes from splitting
  local `main` from `origin/main`).
- **Automatic reconnect sync (manual git push):** whenever any board call succeeds while pending
  writes exist, `CachedRemoteStore` runs a single-flight, lockfile-guarded (`snapshots/<service>/.sync.lock`)
  background `tryAutoSync()` that drains every outbox and refreshes ledger snapshots. Online
  `rattorney land` also runs `rattorney sync` before checking the ledger when pending outbox files
  exist. Pushing local `main` to `origin/main` outside `rattorney land` remains explicit and manual.
- **Live offline signal to `rizzstructions`:** while `store.degraded === true`, the OpenCode adapter
  sets `offline: true` on the published `ContractResponseSnapshot` (and clears it automatically as
  soon as the board answers), letting `rizzstructions`'s `offline-mode` conditional instruction activate conditionally
  with zero tokens spent while online.

## 13. The commit of another checkout: `--repo <dir>` (2026-12-05)

### 13.1 The binding

An approval belongs to the checkout that holds it (§4): the slot of a checkout is keyed by its
canonical git directory, and a session validates in its own worktree. A commit that is made in
another checkout of the same repository therefore finds nothing in its own slot, even when the
request was recorded and validated by the very session that commits.

`rattorney request validation` takes `--repo <dir>` for that case. The flag names **the checkout
that will hold the commit**, and it changes two things:

- the approved tree is built in `<dir>` (the tree the commit will record), not in the checkout of
  the session;
- the approval is written into the slot of `<dir>` (the slot the commit gate of `<dir>` reads).

What does not change: the request record stays in the checkout that recorded it, and the session
that recorded it is the one that validates. The approval is bound, not moved - nothing is copied
from one cache into another.

```bash
# in the worktree that holds the request record
cd /path/to/worktree
rattorney request validation --session <id> --request <id> --verdict completed \
  --repo /path/to/the/primary/checkout --paths <a,b>
```

**When it is needed:** exactly when the commit is made in a checkout other than the one that
holds the request record - a session that validates in its worktree and commits in the primary
checkout. Without `--repo`, the validation binds the approval of the checkout of the session, and
a commit in another checkout is refused with "There is no approval for this commit".

### 13.2 The refusal that leads to the way out

A commit gate that cannot reach the board and finds no approval in its own slot does not stop at
the verdict. It looks at the approval slots of the **other checkouts of the same repository** and
names what it found:

- the worktree that holds the approval, its branch, the request, the session, the approved paths
  and the staged paths;
- the command that binds the approval for the checkout that commits - the command of §13.1, to
  be run in that worktree, with the paths filled in.

When no other checkout holds an approval that could cover the commit, the refusal says where the
request has to be recorded: in a checkout whose records this one can read (its own outbox and the
shared snapshot - not the outbox of another checkout).

The refusal never names a bypass the agent may take. Bypassing the commit gate is the repository
owner's decision, and the refusal says so, pointing at the emergency offline recovery procedure
(configurable via `RATTORNEY_OFFLINE_PROCEDURE`).

## 14. Split workstation storage & single-writer `main` (2026-12-22)

Production experience showed that routing session-scoped request contracts, approval tokens, and
commit ledger entries through the remote board and per-checkout offline lockers (`checkouts/*`),
combined with `rattorney land --local` advancing local `main` ahead of `origin/main`, created a
recurring class of failure: split local `main` vs `origin/main`, stranded per-checkout outbox
entries, and parallel landing races. On 2026-12-22 the maintainer ratified the architectural simplification
that supersedes per-checkout offline lockers (§4, §12, §13) and `--local` landings on remote repos:

- **`SplitStore` (`src/store/split-store.ts`):** When `backend: "remote"` is configured, rattorney
  splits storage cleanly by ownership:
  - **Local SQLite (`~/.local/state/rattorney/rattorney.db`):** owns `requests`, `approvals`
    (tree-bound commit approval tokens), and the repository commit ledger unconditionally. Session
    readings, validations, `pre-commit`, `post-commit`, `pre-push`, and `rattorney land` never
    depend on board reachability.
  - **Remote service + shared offline cache (`CachedRemoteStore`):** owns shared cross-machine work
    items (`tasks`, `incidents`, `memories`) using the shared read-only snapshot and shared
    workstation outbox (`snapshots/<service>/outbox/`), keeping revision preconditions (§10),
    client-side conflict parking (§11), and lockfile-guarded reconnect auto-sync (§12).
  - **One-time legacy migration (`src/store/offline/legacy-migration.ts`):** on first open, legacy
    cached ledger entries and outbox records from pre-2026-12-22 offline caches are imported into
    local SQLite so existing unlanded branches pass ledger checks cleanly. Per-checkout lockers
    (`checkouts/<gitDir-hash>/`, `checkout-context.ts`, `queued-approvals.ts`, `session-locator.ts`)
    are removed.
- **Single-writer `origin/main` (retiring `--local` on remote repos):** On any repository with a
  configured remote, `rattorney land` always pushes to the remote and writes unified
  `refs/landed/<branch>/<time>` (`refs/landed-local/` and `refs/landed-offline/` are retired). When
  the remote is unreachable, `rattorney land` refuses loudly without touching local `main` and
  directs the caller to retry when online or chain follow-up work via
  `rattorney worktree create <branch> --from <session-branch>`. Repositories without any configured
  remote continue to land automatically on the local base branch.
- **Repo-wide landing serialization (`src/land/land-lock.ts`):** Non-dry-run landings acquire
  `<git-common-dir>/rattorney-land.lock` across fetch, preflight, rebase, ledger recording, publish,
  primary checkout sync, `land.after` hooks, and worktree cleanup (releasing before optional
  `pipelineWait`), reclaiming stale locks from dead same-host PIDs and refusing loudly on timeout.
- **Confirmed outage gating & recovery announcement (`src/store/offline/outage-marker.ts`):**
  Before latching offline or writing the machine-wide outage marker, `OutageGate.confirmFailure()`
  probes the board's `/health` endpoint (`HEALTH_CONFIRM_TIMEOUT_MS = 2000 ms`). If `/health`
  answers healthy, the single transient failure does not declare the workstation offline; only when
  `/health` also fails is the outage marked and logged with its failing `operation` and `reason`
  (`OutageCause`). On the `rizzstructions` side, `createOfflineModeInstruction()` suppresses
  transient outages shorter than `minOutageMs` (default `30 000 ms`), names the outage start
  timestamp (`offlineSince`) and `rattorney store health` check during sustained outages, and emits
  a one-turn recovery notice on the next prompt once the board answers again.

## 15. The change feed: the pull that asks for what changed (2026-12-26)

The full pull grew with the history of the board: every `rattorney sync` transferred every
document of the shared work databases, and the transfer grew with the board. The snapshot of a
workstation held 4,585 request records, 4,008 tasks, 820 memories and 46 incidents on 2026-12-22 -
about 72 MB per sync, and often more than the 5 s timeout of the HTTP call.

The feed of CouchDB (`_changes`) is the delta of a database, and the client can hold its position
in it. The slice S5 ("changes since" feed) was built on 2026-12-26:

- **The operation:** `changesSince` on the service of rattorney. It takes the database and the
  cursor and answers with the changed documents (each with its revision `_rev`), the tombstones of
  the deleted documents, and the cursor of the next pull. The CouchDB store answers it with
  `_changes?since=<seq>&include_docs=true`; the in-memory store answers it with its own change log.
  The operation is optional on the store interface: a store that does not know the feed does not
  have the method, and the service answers 404 (`unknown_op`).
- **The cursor:** the snapshot keeps the cursor of every database in `snapshot_meta`
  (`snapshot.db`), next to the time of the last pull. The cursor is written in the same
  transaction as the documents it belongs to - a cursor ahead of the data would skip a change for
  ever, a cursor behind it would only repeat one.
- **The pull:** `pullSnapshot()` asks for the changes since the cursor. The first pull of a cold
  cache asks for the whole feed (the full pull, in the terms of the feed - and the cursor it
  leaves behind is the position of that pull, so the next one is a delta), and every pull after it
  asks only for what changed. The service of an older release does not know the operation and
  answers 404; the client reads that as `UnknownOpError` and takes the full listing
  (`listTasks`, `listIncidents`, `listMemories`), exactly as before. A feed that carries a change
  the snapshot cannot apply (a change without a document, a document that does not match its id)
  falls back to the full listing as well - a skipped change would leave the snapshot stale for ever.
- **The deletions:** a tombstone of the feed removes the document from the snapshot - the same
  result the difference of the ids of a full pull produced, without the difference.
- **The revisions:** the feed carries the revision of every changed document, so the pull needs no
  round trip per document. (The `fillRevisions()` of the request records is gone with the request
  records themselves: they live in the local SQLite leg since 2026-12-22, §14.)

What does not change: the board is the only authority, a write is guarded by the revision it was
read with (§10.1), and a conflict is parked in the client (§11). The feed is a matter of volume -
the deletions it carries are the deletions the full pull found, and the cursor it hands back is the
position of the pull that wrote the documents.


