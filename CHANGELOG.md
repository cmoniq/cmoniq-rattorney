# Changelog

The changelog of `rattorney`. Every release adds a section at the top, and the section of
the newest release is the text of the release of the Forgejo — unchanged, so the release
and the changelog cannot drift apart.

## 0.3.3 - 2026-12-22

### changed

- Require explicit `--local` for local-only landing on remote-tracked repositories so unreachable remotes refuse loudly instead of silently splitting local `main` from `origin/main`.
- Serialize primary checkout synchronization after landing with automatic lossless realignment when local commits already exist upstream, and default new linked worktrees to `origin/main`.
- Normalize the package `bin` path and link the README companion footer to `https://cmoniq.eu`.

### fixed

- Defer store initialization until after the `rattorney land` remote probe, surface sandbox store refusals clearly, and build compiled output atomically to avoid mid-build missing modules.

### documentation

- Document explicit `--local` landing, serialized primary checkout synchronization, and `origin/main` worktree base defaults in `docs/offline-mode.md` and `docs/reference.md`.

## 0.3.2 - 2026-12-22

### fixed

- Reclaim linked worktrees atomically (rename into `.worktrees/.trash/`, prune only the target worktree's git admin entry, delete its branch/landed marks with compare-and-swap, then remove the staged tree) so mid-delete interruptions never leave partial directories without `.git` or corrupt unrelated worktrees.
- Detect and recover broken or prunable session worktree directories missing `.git` in `createSessionWorktree`, resetting stale zero-commit session branches onto `origin/main` (when available) while preserving unlanded session commits.

### documentation

- Document atomic worktree reclamation, partial-directory recovery, and `origin/main` recreation defaults in `docs/reference.md`.

## 0.3.1 - 2026-12-22

### fixed

- resolve symlinks via realpathSync in CLI entrypoint guard (SRQ-HRN-093)

## 0.3.0 - 2026-12-22

### added

- Enforce strict four-ears non-duplication and mood-sentiment discipline across request reading schemas, charter checks, and a new semantic quality evaluator CLI.
- Add `get_incident` MCP tool for reading full incident records.
- Unify `rattorney worktree clean` (with `--untouched-age` and `--path` flags) and automatically reclaim unneeded clean session worktrees on `session.end`.
- Deduplicate repeated identical task notes by incrementing a counter on the last note instead of appending duplicate entries.

### fixed

- Direct `rattorney land` unapproved-commit recovery hints and bundled commit-ledger guidance to `rattorney commit attest --sha <sha> --request <request-id>`, and inherit session ID from the environment when `--session` is omitted.
- Fix primary-checkout write detection for read-only `awk`, closed heredocs, and safe inspection commands, and exempt lazy MCP schema reads from pre-read blocking.
- Check worktree dirty state before reflog timestamps in `worktree clean` and resolve `.worktrees` path matching during `rattorney land`.

### documentation

- Document the four-ears quality evaluator, `get_incident` MCP tool, session worktree cleanup and reclamation, and counted task-note repeats in the README, quickstart, reference, and `llms.txt`.

## 0.2.0 - 2026-12-21

### added

- stdio MCP server self-reload via `process.execve` when the local build changes
- public documentation kit (`README.md`, quickstart, technical reference, `llms.txt`, and visual assets)

### changed

- enforce strict four-ears request readings with schema checks, blocking-ambiguity guards, `--reading` session views, and online MCP repository scoping
- reject `self-disclosure` and `mood` fields on program-origin readings
- update bundled rizzdeck guidance for `--reading`, unasked blocking ambiguities, and `rattorney task confirm-delivery` / `close` after failed post-landing steps

### fixed

- read CLI and MCP server versions from `package.json` instead of hardcoding `0.1.0`
- watch `dist/build-identity.json` ahead of nested entry stamps for reliable MCP self-reload
- clear the offline latch once the remote service answers again so queued writes resume automatically

## 0.1.1 - 2026-12-21

### added

- request contract, commit approval gate, work tasks, incidents, and shared memories backed by CouchDB, SQLite, or the remote HTTP service (`SRQ-RAT-001`, `SRQ-RAT-002`, `SRQ-RAT-003`)
- offline read snapshot and queued write outbox with automatic sync on reconnect (`SRQ-RAT-003`)
- lockodile secret-reference resolution for remote API tokens (`SRQ-LKD-001`, `SRQ-LKD-003`)

### fixed

- filter `WorkEngine.listReadyTasks` to active candidate statuses (`open`, `ongoing`) and fetch only missing `blockedBy` IDs instead of transferring all historical tasks (`SRQ-RAT-003`)
- gzip-compress large HTTP JSON answers (`>= 4096` bytes) when the client accepts `gzip` (`SRQ-RAT-003`)
- include `@cmoniq/cmoniq-lockodile` in the `rattorney` OCI image build (`SRQ-RAT-003`)
