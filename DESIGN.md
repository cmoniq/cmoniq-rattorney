# Rattorney UI — Structural Design

## 1. Primary user jobs
- **Job 1 (primary):** Spot what needs Simon right now (live blocking questions/judgements plus blocked and ready tasks), inspect full context, and launch or resume an IDE session in `<= 2` interactions.
- **Job 2 (secondary):** Review delivery progress (chains, planned, closed, status analytics) and browse read-only incidents and memories.

## 2. Screen archetype
- **Archetype:** `A1 — Triage Queue + Detail Pane` (`05_documentation/06_design/screen-archetypes.md`), `Operate` mode.
- **Why:** Rattorney centers on scanning prioritized task and live-request queues, then opening a single slide-over detail drawer to inspect verification/context or launch an agent session without leaving the queue.

## 3. Screen anatomy & primary flow
- **Top bar (lean, sticky):** Left = `.lc-brand-switcher` wrapping the theme-reactive `.lc-brand-lockup` (`lockup-dark.svg` / `lockup-light.svg`; clickable live cockpits switcher with chevron/count and `Ctrl+K` when siblings are live, static brandmark when `0` are live) + concise live sync state (no duplicated/truncated task counts). Right (max 3–4 controls) = `Launch` composer button (with queued badge), one unified sync/backend status control (folding `Backend` health, `Auto-refresh` switch, and `Refresh`), canonical `.lc-theme-toggle` sun-moon switch, and reserved `i` guide trigger (planned for a later pass).
- **Workspace navigation (non-sticky below top bar):** Shallow `lc-window-tabs` bar separating the five workspaces — `Tasks` (default landing view), `Live` (badged when active sessions/questions need Simon), `Delivery`, `Incidents`, and `Memories` — paired with compact subview toggles (`Cards | Board | Table` in `Tasks`; `Chains | Planned | Closed | Analytics` in `Delivery`). Keeping workspace tabs out of the sticky header preserves narrow-screen viewport space while scrolling.
- **Primary canvas / queue:** One compact filter/scope bar directly above the active queue (eliminating 5 stacked chrome bands and 3× duplicated count readouts). Tasks order attention-first (`blocked` → `ongoing` → `ready`/`open` → `backlog`); `Live` groups in-flight sessions cleanly without duplicating `Load session` / `Resume` buttons on both session headers and every card.
- **Detail / action surface:** Single right-edge slide-over Detail Drawer (task, live request, session timeline, incident, or memory) with an aligned top-right close button; bottom-docked Launch Queue bar + Launch Composer sheet; right-edge `Quotapus` advisor pull-tab (hidden whenever the Detail Drawer or Launch Composer is open, and accessed from `Launch` on `< 880px` so it never collides with content).
- **Primary flow (`<= 2` interactions):**
  - *Triage & launch task:* Scan `Tasks` queue → click task card to open Detail Drawer (1 click) → click `Configure & Launch…` or `Select to launch` (2nd click).
  - *Unblock live session:* Click badged `Live` tab (1 click) → click request card or `Resume in <IDE>` (2nd click).

## 4. Disclosure budget
- **Always visible (Tier 1):** Short task ID (`t-xxxxxx`), project badge, status/readiness cue, title, primary blocker/handoff note signal, `Select to launch`, and workspace attention counters (`Live N`, `Incidents N`).
- **On-demand pane / drawer (Tier 2):** Right-edge Detail Drawer (verification checklist, body, dependencies, notes, session timeline, IDE launch actions), collapsible advanced filter drawer (`Chain`, `Batch model`, `Updated`, facet toggles), Launch Composer sheet, unified Backend/Sync popover, and desktop `Quotapus` advisor drawer.
- **Folded in place (Tier 3):** Full canonical task ID (`task:2026-...`), raw branch/worktree paths, storage backend topology legs and config paths, terminal/closed task groups (`lc-fold-card`), and machine-generated `audit-plans` (opt-in toggle).
- **Modal only (Tier 4):** `Ctrl+K` sibling cockpit quick-jump palette (`lc-dialog`), and reserved `lc-info-dialog` (`i` guide, deferred to a later pass). Never stack modals.

## 5. Cardinality & edge states
- **Empty (`0` tasks / `0` live requests / `0` filter matches):** Centered empty state with formatted `<code>` CLI guidance (`rattorney task create`) or one-click filter reset (`Reset filters` / `Include closed tasks`), without cluttering empty views with zeroed KPI strips.
- **Typical load:** 10–40 active tasks across 3–6 projects, 1–5 live sessions, and 0–5 active incidents.
- **Dense (`200+` tasks) / long text:** Paginated rendering (`Show more`), instant search/project/status/tag filtering, and an optional `Flat | Project | Tag` grouping switcher with collapsible sections; long titles, paths, and identifiers wrap cleanly (`overflow-wrap: anywhere`). At `375px`, task tickets collapse to a clean single-column layout (removing the squeezed 2-column perforated stub), narrow screens default to `Cards` rather than clipped horizontal `Table`, and all workspace/subview controls meet the `44×44px` touch floor.
- **Offline / error / read-only:** Strictly read-only against the rattorney store (`GET`/`HEAD` on store routes; only CSRF-protected `/api/launch*` routes start local IDE sessions). Store outages render an explicit `lc-explain-box` (`role="alert"`) with `Retry` and backend topology diagnostics; SSE disconnects degrade cleanly to polling with an explicit reconnecting chip.

## 6. Anti-goals & flavor overrides
- **Explicit anti-goals:**
  - Strictly read-only against the rattorney store — zero inline create, edit, claim, or close task forms in the Web UI (all store mutations remain in CLI/MCP; only IDE session launch triggers local actions).
  - No overloaded sticky top bar wrapping into multiple rows or consuming `> 15%` of a `375px` viewport.
  - No 3× duplicated count strips stacking above the task queue.
  - No floating `Quotapus` pull-tab overlapping open drawers, launch sheets, or narrow-screen cards.
  - No bordered cards nested inside cards.
- **Flavor / visual overrides:** Core Ligne Claire (`tokens.css`, `core.css`, `components.css`) plus `quotapus`'s embedded project stylesheet (`projects/quotapus.css`, `lc-quotapus-sidebar` via `embeddedIn`), `rattorney` dark/light brand lockups (`lockup-dark.svg`, `lockup-light.svg`), `quotapus.svg`, and the perforated cardstock ticket stub on desktop (`>= 640px`, collapsing cleanly to single-column below `640px`).
