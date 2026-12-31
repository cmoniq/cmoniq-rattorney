---
title: "UC-RAT-009 — Triage work, live sessions, and handoffs in the operations cockpit"
draft_state: ai-generated
verified: 2026-12-31
ai_reason: "Approved by the developer (1A on 2026-12-30 from rattorney-ui-requirements-v4.md; updated 2026-12-31 with all A from 06_agents_working_directory/process-review/drafts/rattorney-external-worker-visibility-requirements-v1.md)."
---

# UC-RAT-009 — Triage work, live sessions, and handoffs in the operations cockpit

> **Status:** Built (`SRQ-RAT-195`, `SRQ-RAT-212`, `SRQ-RAT-213`, `SRQ-RAT-214`, `SRQ-RAT-216`, and `SRQ-RAT-231` built and verified).
>
> **Required by:** [PRQ-RAT-002](../intent/PRQ-RAT-002-finish-work-without-waiting.md), [PRQ-RAT-003](../intent/PRQ-RAT-003-problems-stay-visible.md), [PRQ-RAT-004](../intent/PRQ-RAT-004-work-continues.md)
>
> **Realised by:** `src/cli/ui-command.ts`, `src/ui/`, `page/`, `DESIGN.md`

## The story

The developer opens `rattorney ui` on the workstation between coding sessions. *At a glance the default `Overview` briefing separates **Needs you now** (live sessions waiting on a reply or judgement, tasks handed off to a human with checklist progress, parked offline sync conflicts, blocked or vetoed tasks, and active incidents) from a conditional **Workers** status strip (shown only when external workers report heartbeats, omitted completely on local-only setups), **Ready to start**, and **Running now** (pairing each claimed ongoing task with the owning local `Live` session or external worker status and surfacing clickable external task links for pull requests, reviews, CI runs, or docs across `Overview`, `Tasks`, and the Task Detail Drawer). For a running local live session, the developer either sends a live reply directly into OpenCode or Codex (`codex queue`), attaches a Claude background agent (`claude attach`), or focuses the already-open Claude or Antigravity window (`wmctrl`) through `ide-adapter`—and accepts or dismisses completed judgement requests right inside the drawer. For a human-handover task, the developer ticks off manual verification checks directly in the drawer, writes the outcome, and either hands the task back to an agent (or an opt-in configured external dispatcher) or opens the prefilled Launch Session Composer for an interactive session. For parked sync conflicts or manual blocks, the developer resolves them in one click (`Keep remote` / `Keep local`, `Unblock to Open`). Before closing, the developer scans `Tasks` (with `Waiting` and `Backlog` folded), `Delivery → Planned`, and storage topology health.*

## Actors

developer (primary) · coding agent (supporting) · `ide-adapter` (supporting) · `quotapus` (supporting) · sibling Cmoniq cockpits (`rizzstructions`, `reqcoon`, `wotter`)

## Trigger

The developer opens `rattorney ui` in a browser or IDE side pane (`?embed=pane`) to see what needs attention, respond to or focus running local sessions, resolve human handovers, verification checks, sync conflicts, or manual blocks, dispatch interactive or supervisor work, or audit delivery progress.

## Precondition

`rattorney ui` is running on a loopback address against a configured store (local, split, remote, or CouchDB).

## Basic flow

1. The developer opens the cockpit on `Overview`, sees **Needs you now** prioritized above any conditional **Workers** status strip (shown only when external workers have reported status, displaying live/idle/paused/degraded/stale badges, host, bounded attributes, active task link, and summary) and side-by-side **Ready to start** and **Running now** (with `Live`-correlated task chips, external worker correlation into `Running now` and `Live → Running outside local Live`, and compact clickable external task link chips on `Overview`, `Tasks` cards, and the Task Detail Drawer), plus quiet footer jump links.
2. For a live session awaiting an answer or judgement, the developer clicks `Respond…` (from `Overview` or `Live → Needs you`), inspects the question, evidence, or full timeline, and either sends a live message (`OpenCode` daemon / `Codex queue`), focuses or attaches the running local session via `ide-adapter` (`wmctrl` window focus for live `Claude Code` interactive / `Antigravity`, `claude attach` for `Claude Code` background, or `opencode --session` attach), resumes a stopped session with an inline reply (`POST /api/launch/session`), or concludes the request directly (`Accept request` / `Dismiss / Supersede`).
3. For a task handed off to a human, the developer clicks `Respond…` or `Hand back…`, ticks off manual checks in the promoted interactive **Verification Checklist**, reads the structured handoff and originating session timeline, and either dispatches back to the autonomous **Supervisor**, hands back into the prefilled **Launch Session Composer**, or clears the handoff.
4. For parked offline sync conflicts or manually blocked tasks, the developer resolves the conflict in one click (`Keep board` / `Keep local`) or unblocks the manually blocked task (`Unblock to Open`) directly from `Overview`, `Sync`, or the Task Detail Drawer; vetoed tasks remain protected with full-access `DELETE /supervise/tasks/<id>/veto` guidance.
5. For actionable work on the current workstation or autonomous queue, the developer switches to `Tasks` (canonical `Needs human`, `Blocked`, `Ongoing`, `Open` expanded; `Waiting` and `Backlog` folded), filters by status, project, tag, handoff actor, or host affinity (`This host`), checks `quotapus` pool-labeled room advice, and dispatches queued tasks to either a local **Interactive session** or the autonomous **Supervisor**.
6. For scheduled and historical oversight, the developer opens `Delivery` (`Chains`, chronological `Planned` timed handoffs / wake-ups / `quotapus` windows, `Closed`, `Analytics`), `Incidents`, or `Memories`, follows sibling cockpit links to `reqcoon` or `rizzstructions`, and checks storage topology and sync health.
7. Every allowlisted UI resolution action (`handoff`, `request-close`, `verification`, `conflict-resolve`) and local session control action (`launch`, `launch/session`, `sessions/:id/focus`, `sessions/:id/message`) runs with loopback, same-origin, and CSRF verification, logs structured outcomes via `cmon-logging`, and refreshes the cockpit immediately.

## Alternative flows

- **1a. The store is unreachable or degraded:** The cockpit displays an explicit alert with retry and backend topology diagnostics; offline-cache degradation, queued writes, and parked conflicts surface clearly with 1-click resolution buttons and copyable CLI commands (`SRQ-RAT-194`).
- **1b. Zero items need attention or zero filter matches exist:** `Overview` shows a calm single-line all-clear note above `Ready to start` and `Running now`; `Tasks` shows a clear empty state with one-click filter reset, closed-task toggle, or CLI creation guidance.
- **1c. Zero external workers have reported status:** `Overview` omits the `Workers` strip completely so local-only setups show zero extra chrome.
- **1d. An external worker's heartbeat exceeds its `staleAfterSeconds` threshold (or default `300` seconds):** `rattorney ui` marks the worker `Stale` automatically without requiring a worker write.
- **2a. A live session runs in a foreground TUI (`claude-code` interactive) or desktop GUI (`antigravity`) that lacks live message IPC, or `wmctrl`/X11 is unavailable:** `rattorney ui` delegates to `ide-adapter`, refuses `POST /api/sessions/:id/message` with HTTP `409` without silently forking the session, shows honest capability controls (`Focus window` + `Copy reply`, or `Resume when stopped`), and degrades cleanly when window focusing is unavailable on the host.
- **3a. A UI handoff or verification action targets a task actively claimed by another live session, a terminal task, or an invalid payload:** `rattorney` enforces the work-engine lease fence and input rules, refuses the request with HTTP `409` or `400` naming the holder or invalid field, and leaves the task unchanged.
- **5a. Queued launch tasks carry a human handoff, future handoff wait, developer veto, host mismatch against the running machine, active claim, unresolved predecessors, backlog/blocked status, or batch race:** The Launch Composer and `POST /api/launch` surface explicit pre-launch warnings naming each risk without silently mutating the store.
- **7a. A request targets a disallowed mutation route or fails loopback/origin/CSRF verification (misuse / CSRF):** `rattorney ui` refuses disallowed mutating methods (including `/api/workers`, wake-up snooze, general task CRUD/status edits, claims, veto clearing, and task close) with HTTP `405` (`Allow: GET, HEAD`) and refuses allowlisted resolution, launch, focus, or message requests failing `Host`, `Origin`, `Sec-Fetch-Site`, or constant-time `X-CSRF-Token` checks with HTTP `403` without mutating the store or spawning processes.

## Postcondition

**After success:** Pending live questions, human handovers, verification checks, sync conflicts, manual blocks, and host-scoped agent work are resolved cleanly; running local sessions can be focused, attached, or messaged safely through `ide-adapter` without accidental forks; accepted store mutations persist with full version history, repeat-folded notes, and immediate cache freshness.

**If it fails:** Disallowed, cross-origin, fenced, unsupported-live-IPC, or invalid requests leave the store unchanged and spawn no unintended process; store outages remain explicitly visible.

## Acceptance criteria

| # | Criterion | How it is checked |
|---|---|---|
| 1 | `rattorney ui` binds loopback only, serves all 6 workspaces (`Overview`, `Tasks`, `Live`, `Delivery`, `Incidents`, `Memories`), `?embed=pane`, sibling cockpit links, `Ctrl+K`, and `i` guide with zero raw colour literals, rejects disallowed mutations with `405` (including `/api/live/local`), and enforces loopback/CSRF + argv-only execution on launch, focus, and message routes | `test/ui-server.test.ts`, `test/ui-cockpit-links.test.ts`, `test/ui-launch.test.ts`, `test/ui-launch-composer.test.ts`, `test/ui-work-records.test.ts`, `test/ui-live-control.test.ts` |
| 2 | `Overview` lands calmly with `Needs you now` pathways, `Ready to start`, and `Running now` ↔ `Live` task correlation; `Tasks` folds `Waiting`/`Backlog` by default (auto-expanding on search/filter) and separates `Needs human`; `Live` shows `Needs you` spotlight, flat `< 2h` active rows with claimed tasks, `Running outside local Live`, folded stale sessions, unwrapped worktree repo names, and folded XML notifications; `Planned` orders timed handoffs and wake-ups; zero continuous rest animations | `test/ui-triage-views.test.ts`, `test/ui-overview-and-launch.test.ts`, `test/ui-requests.test.ts`, `test/ui-needs-you-actions.test.ts`, browser verification at `1280px` and `375px` |
| 3 | `/api/tasks` exposes `hosts` and `localHost`; URL `?handoffTo=` / `?host=` filters work; Launch Composer supports both Interactive (pool-labeled `quotapus`, handover resolution/`--ignore-handoff`, warnings, `handoff.summary` prompt seed) and Supervisor dispatch; `POST /api/launch/session` supports optional reply prompt across all 4 IDEs; Task Drawer promotes Verification Checklist on `human-handoff`, prefills Launch Composer from inline responder, and surfaces `Unblock Task` on `manual-block` | `test/ui-server.test.ts`, `test/ui-launch.test.ts`, `test/ui-launch-composer.test.ts`, `test/ui-overview-and-launch.test.ts`, `test/ui-needs-you-actions.test.ts` |
| 4 | `POST`/`DELETE /api/tasks/:id/handoff`, `POST /api/requests/:id/close`, `POST /api/tasks/:id/verification`, and `POST /api/backend/conflicts/resolve` enforce CSRF/loopback `403`, engine validation `400`, active-lease fencing `409`, immediate cache/backend refresh, `cmon-logging` outcome logging, and `405` on all other store mutation paths (including veto clear and snooze) | `test/ui-handoff-actions.test.ts`, `test/ui-needs-you-actions.test.ts`, `test/ui-server.test.ts` |
| 5 | `GET /api/live/local` queries `ide-adapter` with short TTL caching and graceful degradation; `POST /api/sessions/:id/focus` and `POST /api/sessions/:id/message` enforce CSRF/origin/host `403`, payload validation `400`/`413`, unknown-session `404`, `ide-adapter` delegation (with portable detached terminal attach), `409` non-forking refusal on unsupported live IPC, `cmon-logging` outcomes, and honest UI affordances | `test/ui-live-control.test.ts`, `test/ui-requests.test.ts`, `test/ui-server.test.ts`, live workstation verification |
| 6 | `GET /api/workers` returns stored external workers with server-computed staleness and rejects mutations with `405`; `Overview` omits the `Workers` strip when zero workers exist and renders live/idle/paused/degraded/stale worker badges, attributes, and `activeTaskId` correlation into `Running now` and `Live → Running outside local Live` when workers exist; task link chips render safely (`http(s)`-only, `target="_blank" rel="noopener noreferrer"`) across `Overview`, `Tasks`, and Task Detail Drawer | `test/ui-worker-visibility.test.ts`, `test/ui-server.test.ts`, desktop (`1280px`) and mobile (`375px`) browser verification, `check_public_leak_scan.mjs` |

Covered by `SRQ-RAT-195`, `SRQ-RAT-212`, `SRQ-RAT-213`, `SRQ-RAT-214`, `SRQ-RAT-216`, and `SRQ-RAT-231` (and `SRQ-RAT-194` for storage/cache resilience) in [the system requirements](../system-requirements/rattorney.md).
