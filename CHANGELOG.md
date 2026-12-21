# Changelog

The changelog of `rattorney`. Every release adds a section at the top, and the section of
the newest release is the text of the release of the Forgejo — unchanged, so the release
and the changelog cannot drift apart.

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
