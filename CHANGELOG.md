# Changelog

The changelog of `rattorney`. Every release adds a section at the top, and the section of
the newest release is the text of the release of the Forgejo — unchanged, so the release
and the changelog cannot drift apart.

## 0.21.0 - 2027-01-02

### Added

- Accept an optional caller-supplied `abilityCatalog` on `POST /supervise/tasks/:id/claim`, allowing remote supervisors to provide their runner's capability catalog for required task-focus checks when the server has no local `abilities.json`.
- Add a "Last closed" Overview section, 12-state task visuals, icons, and actions, ongoing-task provenance, and updated 5-step UI layout rules in the web UI.

### Changed

- Refresh the web UI across all tabs with Cardstock & Speech Overview components, unified copper section headers, an updated memory view, inline row disclosure, passive wait folding, and quieter secondary zones.

### Fixed

- Fix a web UI event-loop freeze and a 90-second `SIGTERM` shutdown hang.
- Align CSS border-radius rules across `rattorney.css` and `components.css` with canonical radius tokens.
- Clear ambient single-task work tokens during test runs so test invocations preserve their full command line.

### Documentation

- Document caller-supplied `abilityCatalog` on `/supervise/tasks/:id/claim` and note the completed migration of legacy built-in instructions.

## 0.20.0 - 2026-12-31

### Added

- Conclude stale task-linked requests from dead sessions and surface live or unknown sessions during cleanup.
- Add generic external task links, worker status heartbeats, store sync, and a conditional workers strip in the UI.
- Block closing tasks with unvalidated requests and conclude unvalidated requests when a session permanently ends.
- Prevent subagent prompt injection and conclude unvalidated subagent requests when subagents finish.

### Changed

- Use "remote server" terminology in offline-mode guidance and documentation.

### Fixed

- Preserve unchained tasks in the CouchDB `excludeChains` filter and partial indexes.
- Register the read-budget IDE hook in default IDE hook profiles and short-circuit when the read-budget limit is `0`.
- Permit proxied local `Origin` headers matching `X-Forwarded-Host` in the UI CSRF check.

### Documentation

- Document stale task-linked request cleanup, external task links and worker heartbeats, the unvalidated task-close guard, and the subagent session request lifecycle.

## 0.19.0 - 2026-12-31

### added

- move deferred-task matching and wake-up policy into rattorney via contribution contract (SRQ-RAT-197, SRQ-RIZ-040, SRQ-RIZ-084)
- move board outage and offline-mode guidance into rattorney via contribution contract (SRQ-RAT-139, SRQ-RAT-155, SRQ-RIZ-040)
- move post-edit-mirror guidance into rattorney and resolve contribution adherence generically (SRQ-RAT-139, SRQ-RIZ-040, SRQ-RIZ-086)
- move request-reading and accountability-card guidance into rattorney via contribution contract (SRQ-RAT-139, SRQ-RAT-155, SRQ-RIZ-040)
- implement blockedPaths-scoped blocking-question gating (SRQ-RAT-002, SRQ-RAT-052)
- carry safe project context and soften optional focus gate to advisory (SRQ-RAT-175, SRQ-RAT-182, SRQ-RAT-193)
- implement request holds across reading, handoff, and reply contents (SRQ-RAT-226, SRQ-RAT-209)
- consolidate write-time hook refusals into one actionable answer (SRQ-RAT-002, SRQ-RAT-075, SRQ-RAT-175)
- wire 3-class shell command classifier into primary-checkout guard (SRQ-RAT-075)
- log structured refusal and success events for 6 IDE hook gates (SRQ-RAT-002, SRQ-RAT-075, SRQ-RAT-140, SRQ-RAT-175, SRQ-RAT-188)
- tell agents to claim before they work and how to handle conflicting tasks (SRQ-RAT-220, SRQ-RAT-221, SRQ-RAT-222, SRQ-RAT-223, SRQ-RAT-224, SRQ-RAT-225)
- reserve free tasks, claim named tasks and keep conflicting tasks apart (SRQ-RAT-208, SRQ-RAT-220, SRQ-RAT-221, SRQ-RAT-222, SRQ-RAT-223, SRQ-RAT-224, SRQ-RAT-225)
- quiet progressive disclosure for rattorney --help and local MCP schemas (SRQ-HRN-093, SRQ-RAT-148)
- quiet progressive disclosure for rattorney --help and local MCP schemas (SRQ-RAT-175)
- implement passive no-reply defaults and opt-in request/incident triage projections (SRQ-RAT-209, SRQ-RAT-217, SRQ-RAT-218, SRQ-RAT-219)
- add ide-adapter live local session focus/messaging and rename Live spotlight to Needs you (SRQ-RAT-195, SRQ-RAT-212, SRQ-RAT-213, SRQ-RAT-214, SRQ-RAT-216)
- add Overview triage, streamlined interactive/supervisor launcher, Live task correlation, and in-UI Needs you now resolution actions (SRQ-RAT-195, SRQ-RAT-212, SRQ-RAT-213, SRQ-RAT-214)
- accept --json switches, add CLI hints, diff changed trees, and add --staged (SRQ-RAT-004, SRQ-RAT-023, SRQ-RAT-025)
- push claimedOnly and excludeChains task filters into CouchDB (SRQ-RAT-003, SRQ-RAT-150, SRQ-RAT-152)
- keep the lease with the work and end answered handoffs (SRQ-RAT-010, SRQ-RAT-011, SRQ-RAT-210, SRQ-RAT-215)
- improve cockpit triage, handoff parity, and narrow CSRF-guarded handoff actions (SRQ-RAT-195, SRQ-RAT-212, SRQ-RAT-213, SRQ-RAT-214)

### changed

- update SRQ verification cells after deferred-wakeup migration (SRQ-RAT-197, SRQ-RIZ-084)
- decouple task steps from abilities catalog and report missing capabilities (SRQ-RAT-181, SRQ-RAT-182, SRQ-TKB-015)
- default read budget to limit 0 and require confirmed warning delivery (SRQ-RAT-140)
- mark SRQ-RAT-226, SRQ-RAT-209, and hold input rules verified (SRQ-RAT-226, SRQ-RAT-209)
- add opt-in ui.launch.dispatcher seam and simplify solo local Refresh chrome (SRQ-RAT-212, SRQ-RAT-213, SRQ-RAT-214)
- run land.before hooks outside rattorney-land.lock (SRQ-RAT-153, SRQ-RAT-161)

### fixed

- align compiled rattorney rizzplay with rizzler compile default context (SRQ-RAT-197)
- use relative sourceRizzdeck path in compiled rattorney rizzplay (SRQ-RAT-197)
- align consolidated blocking refusal test with advisory optional focus (SRQ-RAT-002, SRQ-RAT-175)
- use synthetic target name in consolidated refusal test for public leak scan (SRQ-RAT-002, SRQ-RAT-075, SRQ-RAT-175)
- prevent concurrent conflictsWith claim races and park colliding offline replays (SRQ-RAT-224)
- unify session-aware task eligibility and add reservation telemetry (SRQ-RAT-208, SRQ-RAT-220)
- build synthetic redaction fixtures dynamically for public leak scan (SRQ-RAT-002, SRQ-RAT-075, SRQ-RAT-140, SRQ-RAT-175, SRQ-RAT-188)
- eliminate full-table task scans in delivery/supervision views and log HTTP 500/503 store errors (SRQ-RAT-200, SRQ-RAT-205)
- build the page outside the workspace when tests import page modules (SRQ-HRN-044)
- use test@localhost in request-triage git fixture (SRQ-RAT-218)
- generalize supervisor session pattern and copy in public UI package (SRQ-RAT-212, SRQ-RAT-213)
- reference full-access veto clear endpoint instead of nonexistent unveto CLI subcommand (SRQ-RAT-214)
- log MCP refusals accurately, add event fields, and reject blank ids (SRQ-RAT-147, SRQ-RAT-175)
- use neutral host names in UI test fixtures for public leak scan (SRQ-RAT-213, SRQ-RAT-214)
- refresh rattorney tool-previews manifest hash (SRQ-RAT-195, SRQ-CLG-005)
- decouple /api/quotapus from CLI model discovery and coalesce launches (SRQ-RAT-195, SRQ-CLG-005)

### quality

- rename test HTTP key fixture for public-leak-scan hygiene (SRQ-RAT-148)

### Documentation

- document deferred-wakeup native policy, private task state, and updated boundary (SRQ-RAT-197, SRQ-RIZ-040, SRQ-RIZ-084)
- document owner-only outage facts and enforced denials vs guidance (SRQ-RAT-139, SRQ-RAT-155, SRQ-RIZ-040)
- record native decision for post-edit-mirror guidance and generic adherence (SRQ-RAT-139, SRQ-RIZ-040, SRQ-RIZ-086)
- record native decision for request-reading and accountability-card guidance (SRQ-RAT-139, SRQ-RAT-155, SRQ-RIZ-040)
- document blockedPaths blocking-question scoping and charter clause (SRQ-RAT-002, SRQ-RAT-052)
- regenerate request-contract charter doc for Row 6 focus policy (SRQ-RAT-175)
- document default limit 0 and confirmed pre-refusal warning (SRQ-RAT-140)
- document request hold CLI commands and MCP tools (SRQ-RAT-226, SRQ-RAT-209)
- document session-aware reservation readiness and telemetry (SRQ-RAT-208, SRQ-RAT-220)
- document RATTORNEY_STORE_TIMEOUT_MS, HTTP 503 mapping, and supervise-active-projects module (SRQ-RAT-200, SRQ-RAT-205)
- describe the reservation of a task and conflicting tasks (SRQ-RAT-208, SRQ-RAT-220, SRQ-RAT-221, SRQ-RAT-222, SRQ-RAT-223, SRQ-RAT-224, SRQ-RAT-225)
- document compact --help --all and solo local MCP schema filtering (SRQ-HRN-093, SRQ-RAT-148)
- document ui.launch.dispatcher seam and solo local Refresh chrome (SRQ-RAT-212, SRQ-RAT-213)
- document passive no-reply defaults and opt-in triage projections (SRQ-RAT-209, SRQ-RAT-217, SRQ-RAT-218, SRQ-RAT-219)
- document Live Needs you spotlight and ide-adapter local session focus/messaging (SRQ-RAT-195, SRQ-RAT-212, SRQ-RAT-216)
- document full-access DELETE veto endpoint instead of nonexistent unveto CLI command (SRQ-RAT-214)
- document Overview landing, Live triage and task correlation, interactive/supervisor launch, and narrow UI resolution endpoints (SRQ-RAT-195, SRQ-RAT-212, SRQ-RAT-213, SRQ-RAT-214)
- document lease renewal by activity, landed tasks and answered handoffs (SRQ-RAT-010, SRQ-RAT-011, SRQ-RAT-210, SRQ-RAT-215)
- document operations cockpit triage, handoff parity, and narrow UI handoff actions (SRQ-RAT-195, SRQ-RAT-212, SRQ-RAT-213, SRQ-RAT-214)

## 0.18.0 - 2026-12-30

### Added

- Reserve a task when a session opens it: opening an `open` task that nobody has claimed (`get_task`, or `rattorney task show <id> --session <id>`) holds it for that session for 5 minutes. Until then no other session can claim it, and `task ready` does not offer it.
- Claim a task as soon as a request names it: a request with the `taskId` of an `open`, unclaimed task claims that task for the session. A request with `taskId: null` claims nothing.
- Keep tasks apart that must not be worked on at the same time: tasks name each other in `conflictsWith` (`--conflicts-with`). While one of them is `ongoing`, the other one waits and its claim is refused. With the user's consent, a session can still claim it with `parallel: true` (`--parallel`); then both sessions are told about the other task and who has to merge.
- Renew the lease of a claimed task while its session is working. An expired lease comes back as long as no other session has claimed the task.
- Set an optional default for questions and judgements that get no reply (`onNoReply`, `--on-no-reply`): the request is then concluded as `accepted` or `superseded` when the session ends or after a number of hours.
- Show how old and how relevant open requests and incidents are with `rattorney request open --triage` and `rattorney incident list --triage` (`triage: true` over MCP).
- Approve exactly the staged files with `rattorney commit approve --staged`, and accept `--json` as a switch for JSON output.
- Start `rattorney ui` with an Overview that lists what needs you now, and answer questions, handoffs and sync conflicts there.
- Bring a live IDE session on this computer to the front, or send it a message, from `rattorney ui`.
- Offer an external dispatcher as a launch target in `rattorney ui` through the optional setting `ui.launch.dispatcher`. It is off by default.

### Changed

- Print a short overview with `rattorney --help`; `rattorney --help --all` prints every command. The local MCP server leaves out fields that need a companion tool or a remote store; they still work when they are sent.
- Name the two sides of a sync conflict `remote` and `local` in `rattorney conflict resolve --keep`. The old names `board` and `client` still work.
- Run the `land.before` hooks before `rattorney land` takes its lock, so a slow check does not hold up other landings.
- Leave a landed task out of `task ready` when all its checks are passed or skipped, except for batch tasks.
- End a handoff to a human when an approved decision sets the status of the task.
- Filter task lists in the database, so that CouchDB sends fewer documents.
- Require `@cmoniq/cmoniq-logging` `^0.8.0` and `@cmoniq/cmoniq-ide-adapter` `^0.17.0`.

### Fixed

- Refuse an empty task or memory id over MCP, and log refused calls as refusals.
- Show the quota in `rattorney ui` without waiting for the list of models.

### Documentation

- Describe reservations, automatic claims and conflicting tasks, the `rattorney ui` Overview, optional CouchDB storage, and the offline cache.

## 0.17.0 - 2026-12-30

### Added

- Allow scoped `batch: null` clearing on `PATCH /supervise/tasks/:id`: full tokens clear any batch mark, while `supervise` tokens clear strictly unclaimed non-audit tasks marked with `requiresIsolation: true` (refusing non-isolated, unmarked, or `audit-plans` tasks with `403` and active claims with `409`).
- Support structured task handoffs across core, CLI (`rattorney task handoff`, handoff flags on create/update/release), MCP tools, HTTP `/supervise/*` routes (`handoffTo`/`host` filters and atomic release handoffs), and `rattorney ui`, keeping future-dated or human-assigned handoffs out of ready-task listings until actionable.
- Include the required reply contents in the answer to a message's last validation or a blocking question — listing each request's result, open questions, earlier requests settled since the message arrived, and the closing state — so agents get the same reply checklist in every IDE, with or without hooks.
- Add canonical two-layer task classification across the core model, CLI (`rattorney task list --effective <e1,e2>`), MCP tools, HTTP routes, and `rattorney ui`, separating each task's stored `status` from its derived `effectiveStatus` (`blocked`, `ongoing`, `open`, `waiting`, `backlog`, `closed`) and structured `holdReasons` (`manual-block`, `deadlocked-predecessor`, `blocked-predecessor`, `vetoed`, `predecessors`, `quota-window`, `stale-lease`, `wake-up`).
- Publish each request's short title in session state for companion tools such as `rizzstructions`.
- Add a unified `Ctrl+K` command palette, an interactive UI guide dialog, and cross-cockpit Light/Dark theme persistence (`?theme=`) in `rattorney ui`.

### Changed

- Require `@cmoniq/cmoniq-rizzler` `^0.8.0`.
- Route lettered options once into the closing `tl;dr` of request-tool reply guidance and make option recommendations conditional.
- Mask secret-shaped values as `[REDACTED]` in `rattorney commit show` diffs with a warning banner for display-only review, without modifying working-tree files, the Git index, or the unmasked tree hash bound by `rattorney commit approve`.
- Tell agents, in the request tools and the request contract skill, that a blocking question stops all changes of the message, so that they finish the independent work of the message before they ask.
- Speed up `rattorney worktree clean` by sharing repository and process snapshots across inspected worktrees.
- Invert message slips to message-first with chain history and align shared cockpit styles in `rattorney ui`.

### Fixed

- Handle a missing `git` binary (`ENOENT`) in landing-blocker checks so remote containerised `rattorney serve` instances can close reconciled tasks via `POST /supervise/tasks/:id/close` without false `unlanded` refusals.
- Guard the `pre-push` hook's `git rev-list` check against an unfetched `remoteSha` when the remote branch has moved ahead.
- Automatically supersede a blocked parent request in the same session when a follow-up reading continues it via `continues` (unless an explicit decision is provided), while keeping undecided `judgement-needed` requests carried.
- Record landed commits on their tasks without loading every task first, which could time out on a large remote board.
- Report the notices of a passing `pre-push` check as notes instead of as error output.
- Remove the temporary files that an interrupted write leaves in the offline cache, and the saved requirement searches of sessions that were idle for more than seven days.
- Fix standalone test execution on Node 22 and keep brand-switcher trigger border styling consistent in `rattorney ui`.

### Documentation

- Document scoped `batch: null` clearing on `PATCH /supervise/tasks/:id` and structured task handoffs across CLI, MCP, and remote service in `docs/work.md`, `docs/reference.md`, and `docs/remote-service.md`.
- Document canonical `effectiveStatus` and `holdReasons` task classification, reply-contents summaries in request tool answers, automatic superseding of continued blocked requests, and display-only secret masking in `docs/reference.md`.
- Document the cleanup of temporary files in `docs/offline-mode.md`.

## 0.16.0 - 2026-12-29

### Added

- Support single-task work-token client mode (`RATTORNEY_WORK_TOKEN` with `RATTORNEY_REMOTE_URL`) across the `rattorney` CLI (`task show`, `task verify`, `task focus-step`, `task note`) and MCP server (`get_task` and narrowed `update_task`), targeting `/work/tasks/<id>/*` and failing closed on out-of-scope operations.
- Let the `supervise` token record the commits of a merged pull request on a task (`POST /supervise/tasks/:id/delivery/merged`).

### Changed

- Require `@cmoniq/cmoniq-config` `^0.10.0`, `@cmoniq/cmoniq-ide-adapter` `^0.16.0`, and `@cmoniq/cmoniq-rizzler` `^0.7.0` so the shared IDE plugin stays on `ide-adapter` 0.16.0 or later.
- Move cockpit navigation links into the left brand switcher in the web UI.

### Fixed

- Start Windows `.cmd`/`.bat` subprocesses safely through `@cmoniq/cmoniq-config` across landing, requirement hashing, `reqflect` calls, and terminal launches.
- Honor disabled IDEs from `cmoniq-tools.json` during `init`, `update`, and skill sync.

### Documentation

- Document `RATTORNEY_WORK_TOKEN` CLI and MCP client mode in `docs/remote-service.md`.

## 0.15.0 - 2026-12-29

### Added

- Add scoped supervision tokens (`--supervise-read-token` / `RATTORNEY_SUPERVISE_READ_TOKEN` for read-only `/supervise/*` views of unfinished tasks, incidents, working sessions, and active projects without developer message text, and `--supervise-token` / `RATTORNEY_SUPERVISE_TOKEN` for task lifecycle mutations, isolated batch marks, and task vetoes), while refusing `/store/*`, `/mcp`, and out-of-scope routes.
- Add a scoped decision token (`--decide-token` / `RATTORNEY_DECIDE_TOKEN`) and `/decide/*` HTTP routes for reading named tasks, batch staleness checks, and atomic, idempotent application of approved decisions with `decision` notes (`--kind decision`, `--approval-id`, `--content-hash`).
- Add run-issued single-task `work` tokens (`POST /work/tokens`, `/work/tasks/:id/*`) bound to one active claim for reading the task, recording commit-SHA verification results, concluding focus steps, and appending non-decision notes, revoked automatically as soon as the claim ends.
- Add task vetoes (`POST`/`DELETE /supervise/tasks/:id/veto`) that exclude vetoed tasks from ready listings and reject claims and batch marks until cleared with the full token.
- Record post-rebase landed commit SHAs (`landedCommits`) on tasks during `rattorney land` and via `POST /tasks/:id/delivery/merged` / `rattorney task record-merge` for merged pull requests.
- Add hookless isolated landing (`rattorney land --isolated-no-hooks --expect-head <sha>`) that skips land hooks, verifies the pinned head SHA, and refuses a moved remote base without silently re-rebasing.

### Fixed

- Surface all tool-drift categories and non-looping remediation guidance in `rattorney doctor`.
- Exempt `update_focus` in UI state checks and cover WSL bash commands in write detection.

### Documentation

- Document the scoped `supervise-read`, `supervise`, `decide`, and run-issued `work` HTTP tokens, task vetoes, idempotent decision notes, and active-project reporting.

## 0.14.0 - 2026-12-28

### Added

- MCP results carry a link (`uiLink`) into the web page when something needs your judgement. The page opens the item named in its address and has a compact view for IDE panes (`?embed=pane`).

### Changed

- The web page clears old content as soon as it loads something new, and the layout no longer jumps.
- The quality check of recorded requests finds more cases in which the facts only repeat what was asked, and refuses a self-disclosure that only states a wish.
- Request ids with the punctuation of an ISO date are accepted when they match an open request of the session. Entries of one validation batch that name the same request are joined.

### Fixed

- The project handbooks of a session are found in every IDE, not only in OpenCode.
- `rattorney worktree clean --fail-on-attention` with exit code 1 is logged as an answer and no longer as a refusal.

## 0.13.0 - 2026-12-28

### Added

- Add optional item tags across tasks, incidents, and memories with `AND` filtering, inherited live-request tags, and `Flat` / `Project` / `Tag` grouping views in `rattorney ui`.
- Add opt-in group-by-project views across `Tasks`, `Closed`, and `Incidents` in `rattorney ui`.
- Add a live `Cockpits` switcher, `Ctrl+K` command palette, running-UI reuse, and a read-only `quotapus` capacity drawer (`/api/quotapus`) in `rattorney ui`.
- Suggest a handover note and fresh session after landing a branch.

### Changed

- Streamline the sticky top bar in `rattorney ui` to at most four controls and deduplicate chrome between `Tasks` and `Live`.
- Keep launched terminal windows open on exit and add standalone working-directory resolution plus macOS and Windows terminal adapters.
- Narrow the worktree guidance trigger to `git worktree add`, move the primary-checkout realign hint onto the checkout guard, and add `followUpCheck` metadata to worktree and landing guard instructions.
- Require `@cmoniq/cmoniq-config` `^0.8.0`, `@cmoniq/cmoniq-ide-adapter` `^0.14.0`, and `@cmoniq/cmoniq-rizzler` `^0.5.0`.

### Fixed

- Fix narrow-viewport (`375px`) card collapse, drawer close pinning, `quotapus` drawer overlap, and empty-state code formatting in `rattorney ui`.
- Allow own-worktree `index.lock` recovery and avoid unnecessary index locks during `rattorney land` and status probes.
- Parse HTTPS remote slugs and fail closed on landing, primary-store, and Git errors.
- Read `created.data.rev` in `CouchDBStore.putMemory()`.
- Check stale inherited requirement contexts against searches and keep evidence paths under `tracked_impl` ungated.
- Omit empty `profile` properties and profile hints from `focus_work`, `read_request.focus`, and focus refusals when no focus profiles are defined.
- Make the unfocused reading reminder actionable, suppress contradictory current-request prompts, exempt scratch `/tmp` shell writes from the focus gate, and preserve active target handbooks across focus changes.
- Preserve open earlier requests on chat-only readings.
- Replace hardcoded placeholder names in public CLI output and refusal messages.

### Documentation

- Document item tags and `Flat` / `Project` / `Tag` grouping, opt-in group-by-project views, the `quotapus` capacity drawer, keep-open terminal launcher and cross-platform adapters, primary-checkout guard reset hints, post-landing handover guidance, handbook preservation, profile-less MCP schemas, `/tmp` focus-gate exemptions, and clean CouchDB setup examples.

## 0.12.0 - 2026-12-26

### Added

- Align the `rattorney ui` cockpit around workflow workspaces (`Live`, `Tasks`, `Delivery`, `Incidents`, `Memories`) with unified cardstock tickets, a live request radar, an in-drawer chronological session timeline loader, and `Resume in <IDE>` controls.
- Add a two-step, CSRF-protected Launch Composer in `rattorney ui` with multi-task selection, model selection, live `quotapus` subscription advice, and pre-launch eligibility and active-claim warnings.
- Add task wake-up triggers (`--wake-after`, `--wake-cue`), task snoozing (`rattorney task snooze`), and a deferred-wakeups publisher.
- Add memory `kind` metadata (`decision`, `mechanism`, `preference`, `episode`), omit superseded memories by default in listings and searches, and fix empty-date fallback handling.

### Changed

- Track written paths and publish `lastWrite` from `@cmoniq/cmoniq-ide-adapter`'s Git before/after worktree diffs in dedicated session worktrees (capturing scripts and `git apply` without shell-parsing ghosts while keeping static `write-detect` fallback in shared checkouts).
- Name the active task and focus step when refusing a file write at the focus gate.

### Fixed

- Exempt plain `git restore` reverts (to index or `HEAD`) from the requirement write gate while keeping cross-ref `--source` restores gated, and report missing governing text hashes explicitly instead of claiming the requirement changed.
- Load optional `~/.config/quotapus/remote.env` fallback in `rattorney` and `rattorney-ui.service` so remote quota advice works cleanly.
- Harden CLI session resolution, worktree claim protection, and the `ongoing` status guard on task claims.
- Exempt store-only `rattorney` task commands from focus and primary-checkout write gates.
- Publish the governing message record (rather than the latest raw record) to `rizzstructions`.
- Trigger all four `rattorney` work skills on both CLI commands and MCP tool invocations.

### Documentation

- Update technical and work references for the redesigned `rattorney ui` workspaces, session timeline and IDE resume, Launch Composer and `quotapus` `remote.env` fallback, task wake-up triggers and snoozing, memory kinds and routing guidance, CLI claim guards, `git restore` exemption, missing text-hash reporting, and Git-backed worktree write tracking.

## 0.11.0 - 2026-12-26

### added

- Add parked conflict inspector and read-only Incidents and Memories tabs to UI (SRQ-RAT-014, SRQ-HRN-109, SRQ-HRN-136)
- keep handbooks and domains of a finished focus for the next request (SRQ-RAT-193)
- Add delta-synced task cache and gzip compression to rattorney UI (SRQ-RAT-014)
- Add purpose-built visual styling for special chains in UI (SRQ-RAT-014, SRQ-HRN-109, SRQ-HRN-136)
- add storage backend topology and live collaboration indicator to task UI (SRQ-RAT-014, SRQ-HRN-109, SRQ-HRN-136)
- include attention summary reason and wayOut in worktree clean json (SRQ-HRN-040, SRQ-RAT-152)
- add cockpit deep links, Chains view, and CSRF-protected IDE session launcher (SRQ-RAT-014, SRQ-HRN-109, SRQ-HRN-136)
- add Reqcoon cardstock tickets, grouped filters, Planned/Closed views, and status-change analytics (SRQ-RAT-014, SRQ-HRN-109, SRQ-HRN-136)
- add strictly read-only task overview UI, CLI, and systemd installer (SRQ-RAT-014, SRQ-HRN-109, SRQ-HRN-136)
- name the current request, ask for it, and move the focus on after a validation (SRQ-RAT-192)

### changed

- Hide task-only filter groups on Incidents and Memories tabs (SRQ-RAT-193)
- Index requirement IDs in UI search so inbound reqcoon links match linked tasks (SRQ-RAT-014)
- rank memory search by whole phrase then matching words (SRQ-RAT-086)
- leave the request contract to the demand for a reading (SRQ-RIZ-080)
- bring the reminders of the deck when their situation begins (SRQ-RIZ-026)

### fixed

- resolve shell redirections in the shell working directory (SRQ-RAT-075)
- report landing problems and refusal exit code in dry run (SRQ-RAT-153, SRQ-RAT-168)
- ship the shared stylesheets with the package of the task overview (SRQ-HRN-136, SRQ-HRN-044)
- record a command of the user like a typed message (SRQ-RAT-176)
- renew a shown requirement in the finished requests of the session (SRQ-RAT-187, SRQ-RAT-188)
- keep caller focus when closing or releasing an unclaimed task (SRQ-RAT-182, SRQ-RAT-175)
- the reset guard speaks for the base branch of the primary checkout, and the delivery recovery lasts until the close (SRQ-RAT-155, SRQ-RAT-168, SRQ-RAT-190)
- keep the worktree of a session that is still running (SRQ-RAT-152, SRQ-HRN-040)

### quality

- name the tests that prove the current request (SRQ-RIZ-005, SRQ-AIA-013)

### removed

- assemble URL-sanitization test fixture without literal credential pattern (SRQ-HRN-116)
- remove five unused files of the legacy shell reader (SRQ-RAT-075)
- rename browser CSRF variable to satisfy public leak scan (SRQ-HRN-116)

### Documentation

- Document Incidents, Memories, and parked conflict inspector in rattorney UI reference (SRQ-RAT-014)
- describe the focus that stays (SRQ-RAT-193)
- Document delta-synced UI task cache and gzip compression (SRQ-RAT-014)
- Document special-chain visual styling in rattorney UI reference (SRQ-RAT-014)
- document storage backend topology indicator in rattorney ui (SRQ-RAT-014)
- document exit codes for rattorney land --dry-run (SRQ-RAT-153, SRQ-RAT-168)
- regenerate reference-jump TOC block (SRQ-RAT-014)
- document federated cockpit deep links, Chains view, and IDE session launcher (SRQ-CFG-004, SRQ-RIZ-055, SRQ-REQ-024, SRQ-RAT-014, SRQ-HRN-109, SRQ-HRN-136)
- document rattorney ui command and components.css adoption (SRQ-RAT-014, SRQ-HRN-136)
- explain the current request (SRQ-RIZ-005, SRQ-AIA-013, SRQ-RAT-192)

## 0.10.0 - 2026-12-26

### Added

- Add `rattorney ui`, a read-only overview of the tasks in the browser, with grouped filters, views for planned and closed tasks, and analytics of the status changes. It listens on loopback addresses only.
- Let `focus_work` name the current request of a session: `requests` alone changes it and keeps the abilities. An id that is no open request of the session is refused, and a session with several open requests and no current one is asked for it.

### Changed

- Bring the reminders of the rizzdeck when their situation begins: precise changes, memorization and worktrees with the recorded reading of a request, task management with the first call that claims, creates or closes a task.
- Remove the reminder about the request contract from the rizzdeck, because `rizzstructions` already asks for the reading of a new message.

### Fixed

- Keep the worktree of a session that is still running when `rattorney worktree clean` removes landed worktrees.
- Keep the focus of the calling session when it closes or releases a task that nobody has claimed.
- Warn about `git reset` only when it targets the base branch `main`, and keep the advice on an unfinished delivery until the task is closed.
- Record a command that the user runs with the `!` prefix in Claude Code like a typed message, so that it can answer an open question.
- Renew the text of a requirement in the finished requests of a session too when it is shown again, so that a file edited earlier can be edited again.

### Documentation

- Document `rattorney ui` and how to name the current request.

## 0.9.0 - 2026-12-26

### Added

- Pull offline-mode snapshots incrementally from the CouchDB change feed since the last saved cursor instead of re-fetching the entire database.

### Fixed

- Honor `QUOTAPUS_REMOTE_URL` and `QUOTAPUS_API_TOKEN` when reading remote `quotapus` limits and served models for batch work.
- Inspect shell commands through `@cmoniq/cmoniq-ide-adapter`'s shared command reader (including escaped backticks inside double quotes) and publish files written by shell commands while preserving session focus.
- Resolve ISO-colon request-ID variants and unambiguous single-open batch omissions cleanly.
- Open the CLI recovery window on refused `rattorney` close, align documentation-warning conditions with configuration, and remove a dead trigger condition.

### Documentation

- Document the incremental CouchDB change-feed pull for offline mode and remote `quotapus` URL precedence with bearer auth for batch reads.

## 0.8.0 - 2026-12-24

### Added

- Derive the active IDE program from `@cmoniq/cmoniq-ide-adapter` and gate MCP `focus_work` exposure on single-owner `focusWorkOwner` resolution via the shared Cmoniq tools registry.

### Changed

- Require `@cmoniq/cmoniq-ide-adapter` `^0.9.0`.

### Fixed

- Gate requirement search prompts and `reqcoon` lookup adapters on both `reqcoon` registry enablement and the `reqcoonLookup` feature toggle.

## 0.7.0 - 2026-12-24

### Added

- Add opt-in telemetry (`rattorney telemetry`), feedback submission (`rattorney feedback`), `doctor` telemetry status, opt-in lifecycle pulses, and pre-idle check-in advisories on `close_task`.
- Implement write-time work-focus gating, atomic `read_request` focus parameters (`profile`, `abilities`, `none`), automatic session binding, and Codex `focus_work` wiring.
- Gate the `contract.requirement-search` charter clause on whether `reqcoon` is registered in the local tools registry.

### Changed

- Enforce write-time `reqcoon` requirement-lookup coverage on tracked project paths and record all `reqcoon` lookups.
- Set Tier 1 `alwaysLoad` MCP metadata, hide schema aliases, and recompile the `rattorney` rizzplay and `manage-tasks` skill for the scoped task-management brief.
- Require `@cmoniq/cmoniq-config` `^0.5.0`, `@cmoniq/cmoniq-logging` `^0.7.0`, and `@cmoniq/cmoniq-ide-adapter` `^0.8.0`.

### Fixed

- Prevent cold-start `focus_work` deadlocks, UUID-typo phantom sessions, and benign read refusals.
- Persist per-session guard warnings across `cli-daemon` respawns and whitelist strictly read-only `rizzstructions` CLI subcommands.

### Documentation

- Document `rattorney telemetry`, `rattorney feedback`, `focus_work` options, write-time focus and `reqcoonLookup` gates, and `reqcoon`-gated charter clauses across `README.md`, `docs/reference.md`, and `llms.txt`.

## 0.6.0 - 2026-12-23

### Added

- Expose the `rattorney task renew` CLI subcommand to extend active task leases while refusing renewals on terminal tasks, and document it across the bundled `manage-tasks` skill.
- Tighten maintenance task planning with code-commit filtering, cooldown enforcement, minimum-commit thresholds, and explicit no-drift closure guidance.

### Fixed

- Preserve existing lease length during renewals so renewals never shorten an active lease, and refuse non-positive lease durations across every interface.
- Normalize Windows UNC and drive paths in the primary-checkout guard.
- Ignore dangling pre-rewrite commit SHAs recorded in `task.commits` once a branch has landed on `main`.
- Exclude external-repository projects from local task maintenance planning.
- Surface stale process-pinned worktrees in `needsAttention` reports.

### Documentation

- Document `rattorney task renew`, lease renewal bounds, external-repository exclusion, maintenance commit filtering, and stale worktree attention in `docs/reference.md` and the work guide.

## 0.5.0 - 2026-12-22

### Added

- Register declarative `mcpServer` metadata during lifecycle setup, delegate `rattorney ide` subcommands to `@cmoniq/cmoniq-ide-adapter`, and ship the compiled `install-rattorney` bootstrap skill.
- Hide `audit-plans` tasks from default `task list` output (opt in with `--all` or `--chain`), add `--title` and `--body` flags to `task update`, reclaim merged-in-base worktrees with `--fail-on-attention` in `worktree clean`, and include ongoing tasks in `ongoing` views.

### Changed

- Relicense `@cmoniq/cmoniq-rattorney` from FSL-1.1-ALv2 to Apache-2.0, update package `homepage` to `https://cmoniq.eu/#tool-rattorney`, add thin GitHub Actions CI workflow and live npm/CI badges, and require `@cmoniq/cmoniq-config` `^0.4.0` and `@cmoniq/cmoniq-ide-adapter` `^0.7.0`.

### Fixed

- Wire `ideHooks` and IDE plugin slots consistently across `init`, `update`, and `uninstall`.
- Purge the local store consistently across backends on `uninstall --purge` and restore missing CLI subcommands.

### Documentation

- Document quiet task lists, `task update` flags, worktree attention checks, ongoing tasks, and an embedded lifecycle diagram across `README.md`, `docs/`, and `llms.txt`.

## 0.4.1 - 2026-12-22

### changed

- execute land.after_unlocked hooks after releasing rattorney-land.lock (SRQ-RAT-161)

### fixed

- forward task status filters, index project/chain queries, add key-only listTaskIds, and memoize CouchDB init (SRQ-RAT-003, SRQ-RAT-014, SRQ-RAT-159)

### Documentation

- document land.after_unlocked hooks outside rattorney-land.lock (SRQ-RAT-161)

## 0.4.0 - 2026-12-22

### added

- expose createdAt and roomPlan on task summaries and add batched task plan writes (SRQ-RAT-144)
- add untouched project rizzdeck checks at validation and landing and sync rizzdeck slices (SRQ-RAT-155, SRQ-RAT-165, SRQ-RAT-168)
- warn on open linked tasks at incident resolve and rattorney land (SRQ-RAT-081, SRQ-RAT-168)

### changed

- record rizzdeck-sync-warning.test.ts in SRQ-RAT-165 verification cell (SRQ-RAT-165)
- validate and retain optional host on delivery checkpoints (SRQ-RAT-185)
- use in-process reqcoon hash lookup with stat-validated cache (SRQ-RAT-187, SRQ-RAT-188)
- eliminate redundant git forks and compress MCP schemas (SRQ-RAT-002, SRQ-RAT-004, SRQ-RAT-023, SRQ-RAT-075, SRQ-RAT-148)
- add conflict rebase recovery, worktree refresh and overlap advisories, and conditional after_rebase hooks (SRQ-RAT-072, SRQ-RAT-153, SRQ-RAT-161, SRQ-RAT-168)
- add standalone prompt cue, conditional worktree/focus MCP filtering, and batch validate_request (SRQ-RAT-002, SRQ-RAT-004, SRQ-RAT-148, SRQ-RAT-175)
- add repo-wide landing lock, retire --local on remote repos, and unify refs/landed (SRQ-RAT-152, SRQ-RAT-161, SRQ-RAT-163, SRQ-RAT-168)
- route session contracts and commit ledger to local SQLite via SplitStore (SRQ-RAT-128, SRQ-RAT-130, SRQ-RAT-132, SRQ-RAT-162)
- the checkout guard judges a command by the places it writes to (SRQ-RAT-075)

### fixed

- stabilize MCP self-reload and offline reconnect tests (SRQ-RAT-128, SRQ-REQ-080)
- rename approval variable in git-perf test to clear leak scan (SRQ-RAT-023)
- index session/open-request/task queries and narrow hot full scans (SRQ-RAT-003)
- confirm board health before marking an outage and log cause (SRQ-RAT-128, SRQ-RAT-134)
- wire WorkEngine into CLI, MCP, and HTTP RequestContractEngine instances (SRQ-RAT-013)
- the commit gate recognises an agent under Claude Code and Codex (SRQ-RAT-023)
- refuse missing root node_modules in worktree bootstrap and land preflight with npm ci way out (SRQ-RAT-151, SRQ-HRN-059)
- bind multi-request commit approval to newly validated request and test r2 write gate (SRQ-RAT-002)
- overlay pending outbox writes on online CachedRemoteStore reads (SRQ-RAT-128, SRQ-RAT-130)

### quality

- mark SplitStore and serialized landing SRQs verified with test evidence (SRQ-RAT-128, SRQ-RAT-132, SRQ-RAT-161, SRQ-RAT-162, SRQ-RAT-168)

### removed

- consume agent session variables from ide-adapter (SRQ-RAT-023, SRQ-AIA-009)

### Documentation

- document optional delivery host on checkpoints and ready summaries (SRQ-RAT-185)
- document open-task warnings, outage health confirmation, and rizzdeck checks (SRQ-RAT-128, SRQ-RAT-165, SRQ-RAT-168)
- document conditional MCP property pruning and optional expected-result (SRQ-RAT-004, SRQ-RAT-148)
- document conflict recovery, worktree refresh, overlap advisories, and after_rebase hooks (SRQ-RAT-072, SRQ-RAT-153, SRQ-RAT-161)
- document batch validate_request and conditional MCP tools in reference (SRQ-RAT-004, SRQ-RAT-148)
- document SplitStore, landing lock, and retired --local in rattorney docs (SRQ-RAT-128, SRQ-RAT-161, SRQ-RAT-168)
- describe how the checkout guard reads a shell command (SRQ-RAT-075)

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
