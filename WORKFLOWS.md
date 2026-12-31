# rattorney — Anticipated Workflows

Anticipated workflows for `rattorney`'s loopback Operations Cockpit (`rattorney ui`, `?embed=pane`), agent turn & task-coordination engines, Git commit/land pipeline, and workstation/remote operations, bridging use cases (`.specify/use-cases/UC-RAT-*.md`) to static screen anatomy ([DESIGN.md](./DESIGN.md)), Attention Moments, `@cmoniq/cmoniq-map` connections, and executable proof tests (`05_documentation/06_design/user-workflows.md`).

Each workflow represents one distinct actor job: human UI triage and dispatch (`WF-RAT-01`..`WF-RAT-04`), coding-agent turn governance (`WF-RAT-05`) and multi-session task coordination (`WF-RAT-06`), developer commit approval and branch landing (`WF-RAT-07`), and operator installation, diagnosis, narrow-token supervision, and offline sync (`WF-RAT-08`).

---

## `WF-RAT-01` — Unblock a waiting live agent session

- **Kind:** `ui`
- **Traces to:** `UC-RAT-009`, `SRQ-RAT-212`, `SRQ-RAT-214`, `SRQ-RAT-216`, `SRQ-RAT-217`, `SRQ-RAT-218`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** An agent session is waiting on a clarification question, judgement, or blocker, and the developer opens `/` (`Overview` `Needs you now`) or `Live` (`Needs you` spotlight) — or follows a `/?session=<id>` `uiLink`
- **Interaction budget:** `0` interactions to see the exact waiting question, `#rN` label, `No reply` default chip, and advisory `staleSignals`; `1` click to `Focus window`, `Attach session`, `Resume in <IDE>`, quick `Accept`, or open `Respond…`; `<= 2` interactions to send a live reply or conclude the request
- **Success criterion:** The waiting session receives the developer's reply via live IPC (`POST /api/sessions/:id/message` on `opencode`/`codex`), surfaces its live window or detached terminal via `ide-adapter` (`POST /api/sessions/:id/focus` without silently forking foreground TUI/GUI sessions), resumes with an optional reply (`POST /api/launch/session`), or concludes cleanly (`POST /api/requests/:id/close`), refreshing the cockpit in place and logging a structured `cmon-logging` outcome
- **Proof:** `test/ui-live-control.test.ts` (`WF-RAT-01`), `test/ui-requests.test.ts` (`WF-RAT-01`), `test/ui-needs-you-actions.test.ts` (`WF-RAT-01`)
- **Connections:** `rattorney -> agents (cli)`, `ide-adapter -> agents (cli)`, `rattorney -> logs (file)`
- **Map view:** `turn`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` (`Needs you now`) or `Live` (`Needs you` spotlight) | Scan waiting live requests (unwrapped repo name, `#rN`, question/evidence, `No reply → accept/supersede` chip, advisory `staleSignals`) and click `Respond…` (or direct `Focus window` / `Attach session` / `Resume in <IDE>` / quick `Accept`) | Queries `GET /api/requests` + `GET /api/live/local` (TTL-cached, SSE `/api/requests/stream` live updates) and opens the Live Request / Session Detail Drawer with folded XML `<task-notification>` turns and honest `ide-adapter` capability controls | 1. First Load (`Overview`) | `/` Live Request / Session Drawer |
| 2a | `/` Live Request / Session Drawer (live IPC supported: `opencode`, `codex`) | Type reply and submit live send (`POST /api/sessions/:id/message`) | Enforces loopback `Host`, same-origin headers, and constant-time `X-CSRF-Token`; dispatches live message via `ide-adapter`, updates drawer feedback in place, and clears the waiting cue once the session advances | 2. Triage (`Tasks` / `Live`) | `/` `Overview` or `Live` |
| 2b | `/` Live Request / Session Drawer (foreground TUI/GUI: `claude-code`, `antigravity`, or stopped session) | Click `Focus window` / `Attach session` (`POST /api/sessions/:id/focus`) + `Copy reply`, or click `Resume in <IDE>` (`POST /api/launch/session` with optional inline reply) | Focuses the running window (`wmctrl`) or spawns a portable argv-only detached terminal attach via `ide-adapter` (never forking a running session), or resumes a stopped session with the reply prompt | 2. Triage (`Tasks` / `Live`) | Local IDE Window / Terminal |
| 2c | `/` Live Request / Session Drawer (judgement ready to close) | Click `Accept request` or `Dismiss / Supersede` (`POST /api/requests/:id/close`), or press `Escape` to close drawer | Persists `accepted` / `superseded` decision with optional reason, refreshes `/api/requests` immediately, and restores keyboard focus to the originating card on close | 2. Triage (`Tasks` / `Live`) | `/` `Overview` or `Live` |

- **Recovery & edge branches:**
  - **Foreground TUI/GUI lacks live message IPC (`claude-code` interactive, `antigravity`) or `wmctrl`/X11 unavailable:** `POST /api/sessions/:id/message` refuses with HTTP `409` without silently forking the session, and the drawer keeps `Focus window` / `Attach session` + `Copy reply` (or `Resume when stopped`) usable → stays at Step 2b.
  - **CSRF/origin/host failure or disabled `ui.launch.enabled` (`403`), oversized/invalid payload (`400`/`413`), or unknown session/request (`404`):** Server refuses without mutating the store or spawning processes and renders `lc-explain-box` (`role="alert"`, `4. Dirty / Error / Recovery`) → stays in drawer.
  - **SSE stream drops or `GET /api/live/local` discovery fails:** SSE degrades to polling with a quiet reconnecting chip (zero pulsing animation), and failed local discovery degrades fail-open without blocking page render → pressing `r` refreshes (`?refresh=1`) to rejoin Step 1.
  - **Zero waiting live sessions:** `Overview` shows a calm all-clear note (zero red chrome) and `Live` drops the red tab badge → exits cleanly.

```mermaid
stateDiagram-v2
  [*] --> WaitingRequest: Open Overview / Live (Needs you)
  WaitingRequest --> LiveDrawer: Click Respond / Inspect
  LiveDrawer --> LiveSent: POST /api/sessions/:id/message [opencode / codex]
  LiveDrawer --> NonForking409: Unsupported live IPC [foreground TUI / GUI]
  NonForking409 --> LiveDrawer: Focus window / Attach session + Copy reply
  LiveDrawer --> Resumed: POST /api/launch/session [stopped session + optional reply]
  LiveDrawer --> ClosedDecision: POST /api/requests/:id/close [Accept / Dismiss]
  LiveSent --> [*]: Session advances + SSE refreshes
  Resumed --> [*]: IDE spawned + drawer closed
  ClosedDecision --> [*]: Request concluded + cockpit refreshed
```

---

## `WF-RAT-02` — Verify a human handover and hand work back

- **Kind:** `ui`
- **Traces to:** `UC-RAT-009`, `SRQ-RAT-213`, `SRQ-RAT-214`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** An agent handed a task to the developer (`human-handoff`) for manual verification or decision — or a `manual-block` task is ready to unblock — and the developer opens it from `Overview` `Needs you now` or `Tasks` (`Needs human` / `Blocked`)
- **Interaction budget:** `1` click (`Respond…`, `Hand back…`, or `Unblock…`) to open the Task Detail Drawer with the promoted Verification Checklist and Human Handover responder; `1` click per manual check toggle; `1` click to `Hand back to agent`, `Hand back & Launch IDE…`, `Unblock to Open`, or `Clear handoff`
- **Success criterion:** Manual checklist updates (`POST /api/tasks/:id/verification`) and handoff/unblock transitions (`POST`/`DELETE /api/tasks/:id/handoff`) pass CSRF and active-lease fencing, preserve task version history and repeat-folded handoff notes, refresh the task cache immediately, and either return the task to an agent queue or prefill the Launch Session Composer (`WF-RAT-03`)
- **Proof:** `test/ui-handoff-actions.test.ts` (`WF-RAT-02`), `test/ui-needs-you-actions.test.ts` (`WF-RAT-02`)
- **Connections:** `rattorney -> logs (file)`
- **Map view:** `turn`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` (`Needs you now`) or `Tasks` (`Needs human` / `Blocked`) | Click `Respond…` or `Hand back…` on a `Needs human` task (or `Unblock…` on a `manual-block` task) | Opens right-edge Task Detail Drawer showing the unified **Human Handover** card (with `handoff.after` countdown, clickable `From session` timeline link, and copyable CLI fallback) and the promoted interactive **Verification Checklist** directly beneath `Structured Handoff` | 1. First Load (`Overview`) | `/` Task Detail Drawer |
| 2 | `/` Task Detail Drawer (Verification Checklist) | Toggle manual verification check status (`passed` / `failed` / `skipped` + optional comment) | Calls CSRF-guarded `POST /api/tasks/:id/verification`, updates the task through the shared work engine, refreshes the in-process task cache immediately, and updates progress in place | 2. Triage (`Tasks` / `Live`) | `/` Task Detail Drawer |
| 3a | `/` Task Detail Drawer (Human Handover / Unblock Task) | Enter concise outcome/next step and click `Hand back to agent` (or `Send to <dispatcher.label>` when opted in), `Clear handoff`, or `Unblock to Open` | Calls `POST` or `DELETE /api/tasks/:id/handoff`, records task version history + repeat-folded handoff note, refreshes task cache, and clears the `Needs human` / `manual-block` item from `Needs you now` | 2. Triage (`Tasks` / `Live`) | `/` `Overview` or `Tasks` |
| 3b | `/` Task Detail Drawer (Human Handover) | Enter outcome and click `Hand back & Launch IDE…` (`Escape` cancels drawer) | Opens Launch Session Composer (`WF-RAT-03`) prefilled with the task, `handoff.summary`, and handover resolution mode without mutating the store until confirmed | 3. Decide / Dispatch | `/` Launch Session Composer (`WF-RAT-03`) |

- **Recovery & edge branches:**
  - **Task actively claimed by another live session (`409` lease fence):** `POST`/`DELETE /api/tasks/:id/handoff` and `POST /api/tasks/:id/verification` refuse without force-breaking the live lease, showing `lc-explain-box` (`role="alert"`, `4. Dirty / Error / Recovery`) naming the claiming session and lease expiry (expired leases remain allowed) → stays at Step 2 or 3a.
  - **Invalid payload, unknown field (such as `force`), or terminal task target (`400`/`404`):** Engine refuses whole with field-specific error detail without mutating the task → stays in drawer.
  - **Vetoed task or disallowed browser mutation (`405`):** Vetoed tasks render zero inline launch/unblock buttons and show full-access `DELETE /supervise/tasks/<id>/veto` guidance; non-allowlisted store mutation routes (including general task edits, claims, snooze, or close) return `405` → exits cleanly.

```mermaid
stateDiagram-v2
  [*] --> HumanTaskDrawer: Click Respond / Hand back / Unblock
  HumanTaskDrawer --> ChecklistUpdated: Toggle check (POST /api/tasks/:id/verification)
  ChecklistUpdated --> HumanTaskDrawer: Cache refreshed in place
  HumanTaskDrawer --> LeaseFenced409: Active lease conflict (409)
  LeaseFenced409 --> HumanTaskDrawer: Name claiming session + lease expiry
  HumanTaskDrawer --> HandedBack: Hand back / Clear / Unblock (POST or DELETE /api/tasks/:id/handoff)
  HumanTaskDrawer --> LaunchComposerWF03: Click Hand back & Launch IDE
  HandedBack --> [*]: Version recorded + removed from Needs you now
```

---

## `WF-RAT-03` — Pick ready work with quota awareness and launch or dispatch a session

- **Kind:** `ui`
- **Traces to:** `UC-RAT-009`, `SRQ-RAT-195`, `SRQ-RAT-212`, `SRQ-RAT-213`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** Developer wants to pick the next ready task(s) for this host, check remaining model subscription headroom via `quotapus`, and start either a local interactive IDE session or (strictly when configured) an external autonomous dispatcher run
- **Interaction budget:** `1` click on `Launch` from `Overview` `Ready to start` or a `Tasks` card to open the Launch Session Composer; `1` confirmation click (`Launch Session` / `Hand back & Launch` / `Send to <dispatcher.label>`) (`<= 2` interactions)
- **Success criterion:** `Tasks` keeps canonical `Needs human`, `Blocked`, `Ongoing`, and `Open` expanded while folding `Waiting` and `Backlog` (auto-expanding on search/filter), surfaces pool-labeled `quotapus` advice (`rec.pool`, `5h`/`Week`) and explicit pre-launch safety warnings, and executes either an argv-only local IDE spawn (`POST /api/launch`) or an opt-in agent handoff (`POST /api/tasks/:id/handoff`) with zero shell injection
- **Proof:** `test/ui-triage-views.test.ts` (`WF-RAT-03`), `test/ui-overview-and-launch.test.ts` (`WF-RAT-03`), `test/ui-launch-composer.test.ts` (`WF-RAT-03`), `test/ui-launch.test.ts` (`WF-RAT-03`), `test/ui-quotapus.test.ts` (`WF-RAT-03`)
- **Connections:** `rattorney -> quotapus (http)`, `rattorney -> agents (cli)`, `rattorney -> logs (file)`
- **Map view:** `batch`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` (`Ready to start`) or `Tasks` Workspace | Scan ready tasks prioritizing `localHost`, or press `/` to search and filter by `Host` (`This host`), `Handoff`, `Project`, or `Tag`; optionally open desktop right-gutter `Quotapus` pull-tab (`>= 881px`) | URL syncs `?host=` / `?handoffTo=` / `?group=`; `Waiting` and `Backlog` remain folded in `lc-fold-card` sections and auto-expand on search/filter; `GET /api/quotapus` renders burn-pace without blocking or mutating | 2. Triage (`Tasks` / `Live`) | `/` `Tasks` or `Overview` |
| 2 | `/` `Tasks` Card or `Overview` `Ready to start` | Click `Launch` (single task) or `+ Queue` on multiple related tasks then `Launch` in the bottom-docked Launch Queue bar | Fetches `GET /api/launch/options` (IDE models, live `quotapus` `rec.pool` recommendations, optional `ui.launch.dispatcher` seam), opens Launch Session Composer, and hides the `Quotapus` pull-tab so zero chrome overlaps | 2. Triage (`Tasks` / `Live`) | `/` Launch Session Composer |
| 3 | `/` Launch Session Composer | Review pre-launch safety warnings, select `Interactive session` (default) or configured `<dispatcher.label>` (only when `ui.launch.dispatcher.enabled: true`), pick IDE/model/effort and handover option (`Hand back & launch` or `Keep handoff & pair (--ignore-handoff)`), optionally expand folded prompt preview | Primary controls fit above the fold at `1280×900`; explicit warning banners flag human-handoff, future `handoff.after`, veto, host mismatch against `localHost`, active claim, unresolved predecessors, backlog/blocked status, or batch race | 3. Decide / Dispatch | `/` Launch Session Composer |
| 4 | `/` Launch Session Composer | Click `Launch Session` / `Hand back & Launch` (or `Send to <dispatcher.label>` when opted in; `Escape` cancels) | Interactive mode runs optional handoff resolution then CSRF-guarded `POST /api/launch` spawning an argv-only terminal/IDE (cwd priority `worktree > config > manifest git root`, keep-open wrapper); dispatcher mode posts `POST /api/tasks/:id/handoff` (`to: "agent"`, `status: "open"`) without spawning a terminal | 3. Decide / Dispatch | Local IDE Terminal or `/` `Overview` |

- **Recovery & edge branches:**
  - **Pre-launch safety warnings (veto, human-handoff, future `handoff.after`, host mismatch, active claim, unresolved predecessors, batch race):** Surfaced explicitly in both the composer and `POST /api/launch` response without silently mutating the store → developer cancels (`Escape`), drops conflicting tasks, or confirms knowingly.
  - **`quotapus` unreachable or slow:** `GET /api/launch/options` and `GET /api/quotapus` degrade cleanly so local IDE selection and launch remain usable without waiting on quota telemetry → continues at Step 3.
  - **Missing IDE/terminal binary, invalid working directory, or disabled `ui.launch.enabled` (`400`/`403`/`500`):** Refuses loudly with diagnostic naming the missing binary or policy block and spawns nothing → stays at Step 3 (`4. Dirty / Error / Recovery`).
  - **Zero tasks match active filters:** Renders `.lc-empty-state` with one-click filter reset and `<code>` CLI creation hint → reset returns to Step 1.

```mermaid
stateDiagram-v2
  [*] --> ReadyScan: Open Overview Ready to start / Tasks
  ReadyScan --> EmptyFilter: 0 tasks match filters
  EmptyFilter --> ReadyScan: Reset filters
  ReadyScan --> ComposerOpen: Click Launch or + Queue -> Launch
  ComposerOpen --> ReadyScan: Escape / Close
  ComposerOpen --> WarningsShown: Veto / handoff / host / claim warnings
  WarningsShown --> ComposerOpen: Adjust queue or handover choice
  ComposerOpen --> InteractiveSpawn: POST /api/launch (+ optional handoff)
  ComposerOpen --> DispatcherQueue: Opt-in dispatcher -> POST /api/tasks/:id/handoff
  InteractiveSpawn --> LaunchError: 400 / 403 / missing binary
  DispatcherQueue --> LaunchError: 400 / 403 / 409 lease fence
  LaunchError --> ComposerOpen: Show lc-explain-box recovery detail
  InteractiveSpawn --> [*]: IDE spawned + composer closed
  DispatcherQueue --> [*]: Queued for dispatcher + cache refreshed
```

---

## `WF-RAT-04` — Spot stalled background work and recover from offline sync conflicts

- **Kind:** `ui`
- **Traces to:** `UC-RAT-009`, `UC-RAT-004`, `SRQ-RAT-194`, `SRQ-RAT-214`, `SRQ-RAT-230`, `SRQ-RAT-231`
- **Actor & surfaces:** Developer · Desktop (`1280px`), IDE side pane (`520px`, `/?embed=pane`), narrow touch (`375px`)
- **Trigger:** Developer checks `Overview` between sessions to see whether external workers stalled, inspect open external task links (PRs, reviews, CI), or recover after a remote store outage left queued writes or parked offline sync conflicts
- **Interaction budget:** `0` clicks to see degraded/stale external workers (`Workers` strip), `Running now` PR/CI link chips, and `Needs you now` parked conflicts; `1` click to `Keep remote` / `Keep local`, open a linked PR/task drawer, or inspect `Sync` / `Storage Backends`
- **Success criterion:** External workers appear only when reported (`0` DOM elements on local-only setups), auto-mark `Stale` past `staleAfterSeconds` (default `300s`), correlate `activeTaskId` onto `Overview` `Running now` and `Live` `Running outside local Live`, render strictly validated `http(s)` task link chips (`target="_blank" rel="noopener noreferrer"`), keep `GET /api/backend` URLs free of credentials, and resolve parked conflicts via CSRF-guarded `POST /api/backend/conflicts/resolve` with immediate cache refresh
- **Proof:** `test/ui-backend-status.test.ts` (`WF-RAT-04`), `test/ui-work-records.test.ts` (`WF-RAT-04`), `test/ui-needs-you-actions.test.ts` (`WF-RAT-04`), `test/ui-worker-visibility.test.ts` (`WF-RAT-04`)
- **Connections:** `rattorney -> logs (file)`
- **Map view:** `ops`

| Step | Place | Affordance (Mouse / Keyboard) | UI State & Feedback | Moment | Next Place |
|---|---|---|---|---|---|
| 1 | `/` `Overview` (`Needs you now`, conditional `Workers` strip, `Running now`) | Scan parked sync conflicts, conditional `Workers` rows (promoting to `.lc-attn-primary` when any worker is `degraded`/`stale`), and clickable external `http(s)` task link chips (`<= 3` inline + `+N`) | Reads `GET /api/workers`, `GET /api/backend`, and `GET /api/tasks`; omits `Workers` strip completely when `0` workers exist; correlates `activeTaskId` and stale badges into `Running now` and `Live` `Running outside local Live` | 1. First Load (`Overview`) | `/` `Overview` |
| 2a | `/` `Overview` (`Workers` strip or `Running now` / `Tasks` card) | Click a worker's `activeTaskId` chip to open Task Detail Drawer (`External Links` section) or click an external PR/CI link chip | External link opens in a new tab (`target="_blank" rel="noopener noreferrer"`) without triggering parent card selection; `activeTaskId` opens the task drawer with full external link history | 2. Triage (`Tasks` / `Live`) | `/` Task Detail Drawer or External Tab |
| 2b | `/` `Overview` (`Needs you now`) or Top Bar `Sync` Popover → `Storage Backends` | Open `Sync` (multi-backend/unhealthy; simplified to quiet `Refresh` on healthy solo local SQLite) to inspect sanitized legs, snapshot age, queued outbox count, and parked conflict details | Displays secret-free sanitized endpoints, per-leg ownership, offline-cache degradation state, and copyable `rattorney conflict resolve` CLI commands alongside 1-click conflict buttons | 4. Dirty / Error / Recovery | `/` Conflict Inspector or `Overview` |
| 3 | `/` `Needs you now` or Conflict Inspector | Click `Keep remote` or `Keep local` on a parked conflict (`POST /api/backend/conflicts/resolve`) | Enforces loopback/origin/CSRF guard, resolves the conflict in favour of remote or local (accepting legacy `board`/`client` aliases), refreshes backend status and task cache immediately, and clears the conflict banner | 4. Dirty / Error / Recovery | `/` `Overview` |

- **Recovery & edge branches:**
  - **Remote store still unreachable during conflict resolution or refresh (`503`):** Keeps cached reads visible, surfaces `lc-explain-box` (`role="alert"`, `4. Dirty / Error / Recovery`) with `Retry`, snapshot age, and copyable `rattorney conflict resolve` CLI commands without losing queued local outbox writes → retry once remote store returns.
  - **Unknown conflict ID (`404`), invalid choice (`400`), or CSRF/origin failure (`403`):** Refuses without discarding either version of the parked conflict → stays at Step 3.
  - **Attempt to mutate `/api/workers` or `/api/backend` directly (`405`):** Strictly read-only endpoints refuse non-`GET`/`HEAD` requests with HTTP `405` (`Allow: GET, HEAD`) → exits cleanly.
  - **Healthy solo local SQLite with `0` external workers:** Omits `Workers` strip (`0` DOM) and collapses top-bar `Sync` into a quiet `Refresh` menu hiding `Storage Backends` → exits cleanly with minimal chrome.

```mermaid
stateDiagram-v2
  [*] --> OverviewStatus: Open Overview (GET /api/workers + /api/backend + /api/tasks)
  OverviewStatus --> LocalQuiet: 0 workers + healthy solo SQLite [Refresh only]
  OverviewStatus --> WorkerAttention: Worker degraded or stale [> staleAfterSeconds]
  WorkerAttention --> TaskOrExternalLink: Click activeTaskId drawer or http(s) link chip
  OverviewStatus --> DegradedOffline: Remote unreachable / queued outbox / parked conflict
  DegradedOffline --> ResolvingConflict: Click Keep remote / Keep local (POST /api/backend/conflicts/resolve)
  ResolvingConflict --> DegradedOffline: 400 / 403 / 404 / 503 [both versions preserved]
  ResolvingConflict --> OverviewStatus: Resolved + backend & task cache refreshed
```

---

## `WF-RAT-05` — Complete a governed agent turn from four-ears reading to validated reply

- **Kind:** `agent`
- **Traces to:** `UC-RAT-001`, `SRQ-RAT-002`, `SRQ-RAT-052`, `SRQ-RAT-075`, `SRQ-RAT-175`, `SRQ-RAT-188`, `SRQ-RAT-209`, `SRQ-RAT-217`, `SRQ-RAT-226`, `SRQ-RAT-228`
- **Actor & surfaces:** Coding agent & human developer · `ide-adapter` hooks (`OpenCode`, `Claude Code`, `Antigravity`, `Codex`), `rattorney` MCP/CLI (`read_request`, `focus_work`, `clarify_request`, `add_request_hold`, `lift_request_hold`, `validate_request`), `rizzstructions` HTTP contract/contribution publisher, and `reqcoon` requirement lookup
- **Trigger:** Developer prompt arrives in a governed agent session via `ide-adapter` (excluding `origin: "program"` prompts and suppressed subagent prompts)
- **Interaction budget:** `1` `read_request` call (optionally with atomic `focus`, `holds`, `ambiguity`, `requirements`, `concepts`) before first mutating tool call; `1` `validate_request` call with observed verification evidence per raised request before final reply
- **Success criterion:** Every non-program prompt records provenance and blocks writes before reading, inside primary checkouts, on active `blockedPaths`, or on uncovered tracked `reqcoon` paths; optional focus emits at most one non-blocking advisory; `open` request holds persist across sessions until explicitly lifted; `validate_request` emits the exact reply-contents contract (`ACTION REQUIRED` vs `SAFE TO CLOSE`); and armed `no-reply default` or unvalidated non-question requests conclude passively on permanent session end without touching sibling sessions
- **Proof:** `test/session-contract-tool.test.ts` (`WF-RAT-05`), `test/scoped-blocking-question.test.ts` (`WF-RAT-05`), `test/requirement-gate.test.ts` (`WF-RAT-05`), `test/request-holds.test.ts` (`WF-RAT-05`), `test/no-reply-default.test.ts` (`WF-RAT-05`)
- **Connections:** `agents -> rattorney (mcp)`, `ide-adapter -> rattorney (hook)`, `rattorney -> rizzstructions (http)`, `rattorney -> reqcoon (cli)`, `rattorney -> logs (file)`
- **Map view:** `turn`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `ide-adapter` prompt hook → `rattorney` | Record incoming prompt + origin (`user` / `program` / `unknown`) and carry undecided earlier `judgement-needed` requests | Advances governing message on top-level non-`program` prompts (leaving state untouched on `origin: "program"` and suppressing contract noise on subagents) and publishes `request-reading` state to `rizzstructions` | Step 2 |
| 2 | `rattorney` MCP / CLI (`read_request`) | Record structured four-ears reading (`requests[]` or read-only `chat`, optional atomic `focus`, `holds[]`, `liftHolds[]`, `ambiguity`, `requirements`, `concepts`, `decisions[]`) | Transitions message to `working`, checks inherited requirement-context hashes via `reqcoon`, surfaces active `open` request holds, publishes `accountability-card` & focus to `rizzstructions`, and unlocks covered writes | Step 3 |
| 3 | `ide-adapter` pre/post-tool hook → `rattorney` gates | Guard every detected file or shell write (reading gate, primary-checkout guard, sibling claim lock, scoped `blockedPaths`, and `reqcoon` tracked-path requirement freshness) | Allows covered writes inside the session worktree, emits at most one optional-focus advisory (never hard-blocking optional focus), attaches post-edit mirrors, and logs structured outcomes | Step 4 |
| 4 | `rattorney` MCP / CLI (`validate_request` / `clarify_request`) | Record observed verification evidence (`completed` or `judgement-needed` with optional `onNoReply`) or ordered blocking question (with optional `blockedPaths`) | Marks requests validated, emits the required reply-contents contract (`ACTION REQUIRED` for un-defaulted judgements/questions or open `holds`, `SAFE TO CLOSE` when every open judgement/question has `onNoReply` and no open `holds`), and binds commit approval | Step 5 |
| 5 | `ide-adapter` `session.end` / lazy idle expiry | Handle permanent session close, subagent `finish`, or idle `afterHours` expiry | Passively concludes armed `onNoReply` defaults (`session-end` / `idle-timeout`) and unvalidated non-question requests on permanent non-`sendProgramPrompt` session end with a one-time notice on next human prompt | Done |

- **Recovery & edge branches:**
  - **Mutating tool before `read_request`, inside primary checkout, on a sibling session's claimed file, on an active `blockedPaths` entry, or on an uncovered tracked `reqcoon` file:** Pre-tool hook refuses beforehand naming the exact rule, session ID, worktree/lookup command, and way out → agent satisfies the prerequisite and retries Step 2 or Step 3.
  - **Blocking ambiguity or `clarify_request` recorded:** Without `blockedPaths`, all writes on the governing message block fail-closed; with `blockedPaths`, disjoint independent work stays allowed while blocked or uncertain-scope writes refuse → lifts when the developer answers in a follow-up turn.
  - **Store unreachable while offline cache is disabled (`SRQ-RAT-017`):** Write gate fails open with an explicit warning and publishes `offline-mode` guidance rather than deadlocking the developer → continues at Step 3.
  - **Per-turn stop (`Antigravity` `NO_TOOL_CALL`, `OpenCode` `session.idle`):** Never falsely fires permanent session-end expiry; armed `onSessionEnd` defaults and open unvalidated requests stay intact until actual session close → resumes cleanly on next turn.

```mermaid
stateDiagram-v2
  [*] --> PromptIngested: ide-adapter prompt hook
  PromptIngested --> WriteRefused: Mutating tool before reading
  WriteRefused --> PromptIngested: Refusal names session + read_request
  PromptIngested --> ReadOnlyTurn: read_request (chat note)
  ReadOnlyTurn --> [*]: Reply contents emitted
  PromptIngested --> Working: read_request (requests + optional focus/holds)
  Working --> ScopedBlock: Blocking ambiguity/question with blockedPaths
  ScopedBlock --> Working: Disjoint writes allowed; blocked paths refused
  Working --> FullBlock: Unscoped blocking ambiguity/question
  FullBlock --> Working: Developer answers in follow-up turn
  Working --> Validated: validate_request (completed)
  Working --> JudgementPending: validate_request (judgement-needed +/- onNoReply)
  JudgementPending --> AutoConcluded: Clean session.end or idle afterHours [onNoReply]
  JudgementPending --> Validated: Follow-up decision (accepted / superseded)
  Working --> AutoConcluded: Permanent session.end without sendProgramPrompt
  Validated --> [*]: Reply contents + commit approval bound
  AutoConcluded --> [*]: Passive notice queued for next human prompt
```

---

## `WF-RAT-06` — Claim a task, step through focus locks, and hand off or close cleanly

- **Kind:** `agent`
- **Traces to:** `UC-RAT-002`, `SRQ-RAT-010`, `SRQ-RAT-182`, `SRQ-RAT-186`, `SRQ-RAT-190`, `SRQ-RAT-210`, `SRQ-RAT-211`, `SRQ-RAT-228`
- **Actor & surfaces:** Coding agent or autonomous batch worker · `rattorney` MCP/CLI (`list_ready_tasks`, `get_task`, `claim_task`, `focus_work`, `update_task`, `release_task`, `close_task`, `rattorney task handoff / confirm-activate`), and `rizzstructions` focus publication
- **Trigger:** Agent or batch runner picks up a multi-session task from the shared queue (optionally carrying dependency chains, structured handoffs, verification checks, or ordered task-focus steps)
- **Interaction budget:** `1` `list_ready_tasks` / `get_task` lookup + `1` `claim_task` call to acquire a lease; `1` step conclusion per declared focus step; `1` `release_task` / `task handoff` or `close_task` call to finish
- **Success criterion:** Blocked, future-`handoff.after`, `human-handoff`, and already-landed tasks stay excluded from ready lists; `claim_task` verifies every required step capability against the machine's ability catalog before granting a lease, locks active required abilities as a mandatory lower bound, enforces strict step order and evidence notes, clears active handoffs on claim/close while keeping append-only `handoff` notes, and allows `close_task` (`completed`) only when focus steps, landed-revision verification checks, post-land activation, and calling-session validations are all settled
- **Proof:** `test/task-focus.test.ts` (`WF-RAT-06`), `test/task-handoff.test.ts` (`WF-RAT-06`), `test/task-landing.test.ts` (`WF-RAT-06`), `test/unvalidated-session-end.test.ts` (`WF-RAT-06`)
- **Connections:** `agents -> rattorney (mcp)`, `rattorney -> rizzstructions (http)`, `rattorney -> logs (file)`
- **Map view:** `batch`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `rattorney` MCP / CLI (`list_ready_tasks` / `get_task`) | Inspect ready tasks (filtering optional `--host` / `--handoff-to`) and check pre-claim `missingRequiredCapabilities` and open `holds` | Excludes tasks with unfinished predecessors, future `handoff.after` (`handoff-wait`), due `human-handoff`, or already-landed passed checks; surfaces unavailable required step capabilities by step without removing readiness for capable workers | Step 2 |
| 2 | `rattorney` MCP / CLI (`claim_task`) | Claim the task for the current session (refusing `human-handoff` unless `ignoreHandoff: true` / `--ignore-handoff`) | Grants lease, clears active `handoff` field (preserving append-only history), activates first unfinished focus step (locking resolved required abilities as mandatory lower bound while keeping `recommended` optional), and publishes focus to `rizzstructions` | Step 3 |
| 3 | `rattorney` MCP / CLI (`focus_work`, `update_task`, step conclude/skip) | Work inside the active step (adding needed abilities via `focus_work`), record verification checks, and conclude/skip steps strictly in order with non-empty evidence or skip reason | Refuses omitting a mandatory required step ability or skipping out of order; unloads concluded step and activates the next step (or unloads task lock after final step) | Step 4 |
| 4a | `rattorney` MCP / CLI (`release_task` / `rattorney task handoff`) | Hand work to `human` or `agent` (optional `host`, `after`, `note`) when stopping mid-task or needing manual review | Atomically records structured handoff + repeat-folded `handoff` note, releases lease, unloads active focus lock, and moves task to `open` (or `human-handoff` / `handoff-wait` classification) for `WF-RAT-02` | Done |
| 4b | `rattorney` MCP / CLI (`close_task`) | Close task (`completed` / `declined` / `superseded` / `dropped`) after landing (`WF-RAT-07`) and validating calling session's open requests | Verifies zero unfinished focus steps, passed checks matching landed/same-patch revision (or explicit replacement), completed `activate` step (or manual `confirm-activate`), and zero open unvalidated calling-session requests; unloads task focus and closes task | Done |

- **Recovery & edge branches:**
  - **Required step capability missing from machine's ability catalog:** `claim_task` refuses without granting a lease or changing status, naming each missing capability by step and offering reassignment to a capable worker or developer → leave unclaimed or hand off (`Step 4a`).
  - **Task carries `human-handoff` or active lease from another session:** `claim_task` refuses (`human-handoff` requires explicit `--ignore-handoff` / `ignoreHandoff: true`; live sibling lease blocks takeover) → pick another ready task or wait for `WF-RAT-02`.
  - **Calling session still holds an open unvalidated task-linked request, unfinished focus step, mismatched check revision, or pending `activate` step:** `close_task` (`completed` without `force`) refuses naming each open request ID, unfinished step, or `confirm-activate` way out → validate request (`WF-RAT-05`), finish step, or confirm activation, then retry Step 4b.
  - **Mid-task catalog disappearance when advancing to the next step:** Keeps the concluded step's outcome recorded, unlocks the session, and returns missing required capabilities with reassignment options → hand off cleanly at Step 4a.

```mermaid
stateDiagram-v2
  [*] --> ReadyQueue: list_ready_tasks / get_task
  ReadyQueue --> ClaimRefused: Missing required capability / human-handoff / live lease
  ClaimRefused --> ReadyQueue: Leave for capable worker or resolve handoff
  ReadyQueue --> ClaimedStep: claim_task [lease + step 1 lock published]
  ClaimedStep --> ClaimedStep: Conclude/skip active step -> activate next step
  ClaimedStep --> HandedOff: release_task / task handoff [lock unloaded]
  ClaimedStep --> CloseRefused: Unfinished step / unvalidated request / activate pending
  CloseRefused --> ClaimedStep: Validate request / finish step / confirm-activate
  ClaimedStep --> Closed: close_task [all gates passed, lock unloaded]
  HandedOff --> [*]: Queued for human (WF-RAT-02) or next agent
  Closed --> [*]: Task resolved
```

---

## `WF-RAT-07` — Approve commits and land a session worktree branch onto `main`

- **Kind:** `dev`
- **Traces to:** `UC-RAT-005`, `UC-RAT-007`, `SRQ-RAT-023`, `SRQ-RAT-132`, `SRQ-RAT-149`, `SRQ-RAT-153`, `SRQ-RAT-161`, `SRQ-RAT-162`, `SRQ-RAT-163`, `SRQ-RAT-164`
- **Actor & surfaces:** Developer or coding agent · `rattorney commit`, `rattorney land`, `rattorney primary realign`, Git hooks (`pre-commit`, `commit-msg`, `post-commit`, `pre-push`), and local SQLite ledger (`SplitStore`)
- **Trigger:** Verified work on a `session/<id>` linked worktree is ready to commit and land onto the base branch
- **Interaction budget:** `1` commit-approval + `git commit` per commit; `1` `rattorney land` invocation to verify, rebase, push, and synchronize the primary checkout
- **Success criterion:** Every agent commit matches an exact local SQLite approval tree (verified fail-closed independent of remote server reachability), passes `commitFormat` and duplicate-requirement-ID checks, acquires `<git-common-dir>/rattorney-land.lock`, runs `land.before` and conditional `land.after_rebase`, rebases with backup-ref and ledger-attribution continuity, pushes without force, synchronizes the primary checkout without overwriting dirty files, and runs `land.after` / `land.after_unlocked`
- **Proof:** `test/approval-tree.test.ts` (`WF-RAT-07`), `test/commit-msg-gate.test.ts` (`WF-RAT-07`), `test/land-commands.test.ts` (`WF-RAT-07`), `test/land-hooks.test.ts` (`WF-RAT-07`), `test/primary-guard.test.ts` (`WF-RAT-07`)
- **Connections:** `rattorney -> reqcoon (cli)`, `rattorney -> logs (file)`
- **Map view:** `ops`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | `rattorney commit` + `pre-commit` / `commit-msg` / `post-commit` hooks | Bind commit approval to validated request tree in local SQLite (`SplitStore`), validate `commitFormat` rules and duplicate requirement IDs, and record the commit in the local ledger | Refuses unapproved/altered agent commits, header/area violations, or duplicate requirement IDs (even on owner commits); records request attribution locally even when the shared remote server is down | Step 2 |
| 2 | `rattorney land` (preconditions + lock + `land.before`) | Acquire repo-wide advisory land lock, verify linked worktree (clean tree, no merge commits, local ledger approvals, commit headers), and execute configured `land.before` commands | Serializes parallel landings, reclaims stale dead-PID locks, and aborts with zero Git mutations if any precondition or `land.before` gate fails | Step 3 |
| 3 | `rattorney land` (rebase + `land.after_rebase` + push) | Record backup ref, rebase onto upstream base (recording rebased commits in the local ledger), run `land.after_rebase` only when base moved, probe remote, push without force, and mark `refs/landed/<branch>/<time>` | Advances base branch with full ledger continuity and refuses loudly without modifying local `main` when a configured remote is unreachable | Step 4 |
| 4 | `rattorney land` (primary sync + `land.after` / `land.after_unlocked`) | Fast-forward or lossless-auto-realign primary checkout (`SRQ-RAT-164`), run `land.after` under lock, release lock, and run `land.after_unlocked` | Leaves uncommitted primary files byte-identical, passes `RATTORNEY_BASE_SHA`/`RATTORNEY_LANDED_SHA`/`RATTORNEY_PUSHED`/`RATTORNEY_CHANGED_PATHS`, and reports post-land hook failures as non-fatal warnings | Done |

- **Recovery & edge branches:**
  - **Primary checkout targeted, dirty tree, merge commit, missing ledger approval, or `land.before` failure:** `rattorney land` refuses before changing any Git ref and names the failing check and way out → fix on session branch and retry Step 1 or Step 2.
  - **Rebase conflict or `land.after_rebase` failure:** Aborts rebase cleanly while keeping the backup ref (`refs/land-backup/...`) and releasing the advisory lock; re-running `rattorney land` after manual rebase recovers ledger attribution and backup-ref continuity → resolve conflict, re-test, and rejoin Step 2.
  - **Configured remote unreachable (`SRQ-RAT-161`):** Refuses loudly without touching local `main` (preventing split-brain) and suggests retrying when online or branching via `rattorney worktree create ... --from <branch>` → retry Step 3 once reachable.
  - **Dirty file in primary checkout overlaps landed commits (`SRQ-RAT-163`):** Keeps every uncommitted file in the primary checkout byte-identical; refuses landing on local-only repos, or keeps the remote push while skipping `land.after` with an explicit warning naming the overlapping file → clean primary checkout and run `rattorney primary realign --apply`.

```mermaid
stateDiagram-v2
  [*] --> ApprovedCommit: Validate request + commit gate + local SQLite ledger
  ApprovedCommit --> LandPrecheck: rattorney land (repo lock + land.before)
  LandPrecheck --> ApprovedCommit: Dirty / primary / unapproved / land.before failed
  LandPrecheck --> Rebasing: Backup ref saved -> rebase onto upstream base
  Rebasing --> ConflictAbort: Conflict or land.after_rebase failed [backup ref kept]
  ConflictAbort --> LandPrecheck: Manual rebase + re-test [ledger recovered]
  Rebasing --> Pushing: Remote reachable -> non-force push + refs/landed
  Rebasing --> RemoteBlocked: Configured remote unreachable [main untouched]
  Pushing --> PrimarySync: Fast-forward or lossless auto-realign primary
  PrimarySync --> PrimaryDirtyWarn: Overlapping dirty primary file [files untouched, after skipped]
  PrimarySync --> PostHooks: Run land.after -> release lock -> land.after_unlocked
  PostHooks --> [*]: Landed and synced
```

---

## `WF-RAT-08` — Install, diagnose, and supervise `rattorney` across hosts and narrow tokens

- **Kind:** `ops`
- **Traces to:** `UC-RAT-008`, `UC-RAT-006`, `UC-RAT-004`, `SRQ-RAT-130`, `SRQ-RAT-131`, `SRQ-RAT-156`, `SRQ-RAT-170`, `SRQ-RAT-171`, `SRQ-RAT-172`, `SRQ-RAT-199`, `SRQ-RAT-230`
- **Actor & surfaces:** Operator & external supervisor · `rattorney` CLI (`init --yes`, `update`, `doctor --json`, `uninstall`, `sync`, `conflict resolve`), `@cmoniq/cmoniq-rizzler` skill delivery, and `rattorney` remote HTTP service (`/supervise/*`, `/decide/*`, `/work/*`)
- **Trigger:** Operator bootstraps or upgrades a workstation, runs `rattorney doctor --json` to repair drift, connects an external supervisor/worker with scoped bearer tokens, or drains the offline outbox after a remote outage
- **Interaction budget:** `1` CLI command (`rattorney init --yes`, `update`, `doctor --json`, or `sync`); `1` authenticated HTTP call per external worker heartbeat (`PUT /supervise/workers/:id`) or supervision read (`GET /supervise/*`)
- **Success criterion:** `init --yes` is idempotent across config, store, charter, tools registry, and `rizzler` skills; `update` migrates config and brings `doctor --json` to exit `0`; narrow tokens (`supervise-read`, `supervise`, `decide`, `work`) enforce constant-time auth and strict route isolation (`401`/`403`) with zero developer message leakage; `PUT /supervise/workers/:id` validates its strict allowlist and server-stamps `heartbeatAt`; and `sync` replays coalesced outbox writes in order while parking server-side conflicts safely
- **Proof:** `test/lifecycle-cli.test.ts` (`WF-RAT-08`), `test/narrow-tokens-supervise.test.ts` (`WF-RAT-08`), `test/worker-status.test.ts` (`WF-RAT-08`), `test/offline-cache.test.ts` (`WF-RAT-08`)
- **Connections:** `registry -> rattorney (file)`, `rattorney -> logs (file)`
- **Map view:** `ops`

| Step | Surface | Action | State & Output | Next |
|---|---|---|---|---|
| 1 | Workstation CLI (`rattorney init --yes` / `update` / `doctor --json`) | Initialize or migrate JSON config, store, charter, `cmoniq-tools.json` registry entry, Git hooks, and `rizzler`-compiled skills | Repeating `init --yes` is byte-identical; `doctor --json` checks config, store, charter, skills, registry, hooks, and telemetry, exiting `0` only when all checks pass | Step 2 |
| 2 | Remote HTTP service (`/supervise/*`, `/decide/*`, `/work/*`) | Authenticate external supervisors, decision gateways, or batch workers with constant-time narrow bearer tokens | Grants only scope-owned routes (returning tasks, incidents, worker statuses, and active projects without developer message texts) and refuses `/store/*`, `/mcp`, or out-of-scope routes with `403` | Step 3 |
| 3 | External worker → `PUT /supervise/workers/:id` | Report live worker status (`label`, `state`, optional `host`, `activeTaskId`, `summary`, `<= 6` attributes, `http(s)` `url`, `staleAfterSeconds`) | Validates strict allowlist (rejecting caller-supplied `heartbeatAt` or unknown fields with `400`), server-stamps `heartbeatAt`, syncs across store backends, and surfaces live/stale status to `WF-RAT-04` | Step 4 |
| 4 | Offline cache → `rattorney sync` / `conflict resolve` | Replay queued shared work-item writes (`tasks`, `incidents`, `memories`) in creation order once remote server recovers | Coalesces repeated edits to the same record without self-conflict; parks server-refused concurrent edits alongside the remote version for explicit resolution (`rattorney conflict resolve` or `WF-RAT-04`) | Done |

- **Recovery & edge branches:**
  - **Missing/drifted skills, legacy TOML config, or broken hook detected by `rattorney doctor --json`:** Exits non-zero naming the exact failing check and repair command (`rattorney update` or `rattorney config migrate --apply`) without silently rewriting state → run repair command and re-check Step 1.
  - **Missing/unknown bearer token (`401`), out-of-scope narrow token (`403`), or duplicate tokens across configured scopes at startup:** Refuses cleanly without naming valid tokens or scopes; startup refuses duplicate scope tokens fail-closed → fix token configuration and retry Step 2.
  - **Malformed worker heartbeat (`> 16 KiB`, non-HTTP(S) `url`, `> 6` attributes, or caller-supplied `heartbeatAt`):** `PUT /supervise/workers/:id` refuses with `400`/`413` leaving existing stored worker status intact → fix payload and retry Step 3.
  - **Server-side concurrent edit during `rattorney sync` (`SRQ-RAT-131`):** Parks the conflicting write alongside the remote version without discarding local edits → resolve via `rattorney conflict resolve` or `WF-RAT-04`.

