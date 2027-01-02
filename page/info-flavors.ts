/**
 * Flat-by-ID Flavor Registry for `rattorney`'s in-app Info Dialog (`lc-info-dialog` v1.4.0).
 *
 * Uses strictly safe DOM construction (`mk()`) with canonical Ligne Claire production classes
 * and zero raw colour literals (`SRQ-HRN-109`).
 */

export interface RattorneyFlavor {
  readonly id: string
  readonly project: "rattorney"
  readonly kind: "section" | "component" | "leaf"
  readonly coreComponent: string
  readonly name: string
  readonly summary: string
  readonly explanation: string
  readonly anchor: string
  readonly children?: readonly string[]
  readonly buildSpecimen: () => HTMLElement
  readonly buildMini?: () => HTMLElement
}

export function mk<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string | undefined> = {},
  children: readonly (Node | string)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  for (const [key, val] of Object.entries(attrs)) {
    if (val === undefined) continue
    if (key === "class") node.className = val
    else node.setAttribute(key, val)
  }
  for (const child of children) {
    node.append(typeof child === "string" ? document.createTextNode(child) : child)
  }
  return node
}

function badge(label: string, stateClass: string): HTMLElement {
  return mk("span", { class: `lc-telemetry-tag ${stateClass}` }, [
    mk("span", { class: "lc-telemetry-led", "aria-hidden": "true" }),
    label,
  ])
}

export const RATTORNEY_FLAVORS: ReadonlyMap<string, RattorneyFlavor> = new Map<string, RattorneyFlavor>(
  (
    [
      {
        id: "rattorney.cockpit",
        project: "rattorney",
        kind: "section",
        coreComponent: "lc-panel",
        name: "Operations Cockpit",
        summary: "Operations cockpit for triaging tasks, structured handoffs, live agent requests, delivery timelines, incidents, and memories.",
        explanation:
          "rattorney's cockpit opens on Overview so live requests waiting on you, human handoffs, active incidents, ready tasks, and running sessions read in one glance. Switch workspaces along the top folder tabs to filter Tasks, triage Live sessions, inspect Delivery timelines, or launch interactive coding sessions.",
        anchor: "#workspace-switcher",
        children: [
          "rattorney.workspaces",
          "rattorney.summary",
          "rattorney.task-card",
          "rattorney.detail-drawer",
          "rattorney.sync-backend",
        ],
        buildSpecimen: () =>
          mk("div", { class: "specimen-stack" }, [
            mk("div", { class: "chip-row", "data-part": "rattorney.workspaces" }, [
              mk("span", { class: "lc-win-tab", "aria-selected": "true" }, ["Overview"]),
              mk("span", { class: "lc-win-tab" }, ["Tasks"]),
              mk("span", { class: "lc-win-tab" }, ["Live"]),
              mk("span", { class: "lc-win-tab" }, ["Delivery"]),
            ]),
            mk("div", { class: "lc-summary-strip", "data-part": "rattorney.summary" }, [
              mk("div", { class: "lc-summary-item" }, [mk("span", { class: "lc-summary-value lc-mono" }, ["1"]), mk("span", { class: "lc-summary-label" }, ["Needs human"])]),
              mk("div", { class: "lc-summary-item" }, [mk("span", { class: "lc-summary-value lc-mono" }, ["1"]), mk("span", { class: "lc-summary-label" }, ["Blocked"])]),
              mk("div", { class: "lc-summary-item" }, [mk("span", { class: "lc-summary-value lc-mono" }, ["6"]), mk("span", { class: "lc-summary-label" }, ["Open"])]),
            ]),
            mk("article", { class: "lc-card is-compact", "data-part": "rattorney.task-card" }, [
              mk("div", { class: "lc-card-head" }, [mk("h4", {}, ["t-73035c · Task ticket"]), badge("READY", "st-aligned")]),
              mk("p", { class: "lc-small-print" }, ["Cards, Board, and Table views share the same live filters"]),
            ]),
            mk("div", { class: "lc-row", "data-part": "rattorney.detail-drawer" }, [
              mk("span", { class: "lc-row-main" }, [
                mk("span", { class: "lc-row-name" }, ["Detail & Quotapus Drawers"]),
                mk("span", { class: "lc-row-detail" }, ["Dependencies, session transcript, and quota room advisor"]),
              ]),
            ]),
            mk("div", { class: "chip-row", "data-part": "rattorney.sync-backend" }, [
              mk("span", { class: "lc-button lc-button-small", tabindex: "-1" }, ["Launch"]),
              mk("span", { class: "lc-button lc-button-small", tabindex: "-1" }, ["Sync"]),
              mk("kbd", { class: "lc-kbd" }, ["Ctrl+K"]),
            ]),
          ]),
      },
      {
        id: "rattorney.workspaces",
        project: "rattorney",
        kind: "leaf",
        coreComponent: "lc-window-tabs",
        name: "Workspace Tabs",
        summary: "Six top-level tabs separating Overview, Tasks, Live requests, Delivery timelines, Incidents, and Memories.",
        explanation:
          "Every rattorney workspace rests directly on the drafting grid under external Drafting Copper section headers (zero nested double borders) and distinguishes record kinds by physical Ligne Claire form rather than text tags: comic speech balloons are live agent requests awaiting your reply (on Overview and Live), perforated cardstock tickets are tasks and incidents, split Board-vs-Local slips are offline sync conflicts, dashed blueprint notes fold passive tasks waiting on running work (showing actual task and predecessor titles), recessed archival trays fold stale cleanup, backlog, and resolved history, rounded session cards contrast with squared external worker plates, and copper-ruled index cards hold durable Memories. Click any card for its full Detail Drawer.",
        anchor: "#workspace-switcher",
        buildSpecimen: () =>
          mk("div", { class: "chip-row" }, [
            mk("span", { class: "lc-win-tab", "aria-selected": "true" }, ["Overview"]),
            mk("span", { class: "lc-win-tab" }, ["Tasks"]),
            mk("span", { class: "lc-win-tab" }, ["Live"]),
            mk("span", { class: "lc-win-tab" }, ["Delivery"]),
            mk("span", { class: "lc-win-tab" }, ["Incidents"]),
            mk("span", { class: "lc-win-tab" }, ["Memories"]),
          ]),
        buildMini: () => mk("span", { class: "lc-win-tab", "aria-selected": "true" }, ["Overview"]),
      },
      {
        id: "rattorney.summary",
        project: "rattorney",
        kind: "leaf",
        coreComponent: "lc-summary-strip",
        name: "Status Summary Strip",
        summary: "Compact clickable counts on Tasks separating Needs human, Blocked, Ongoing, Open, Waiting, Backlog, and Closed.",
        explanation:
          "The summary strip appears only on the Tasks workspace so other workspaces keep their own KPI surfaces uncluttered. Clicking Needs human isolates human-handoff tasks directly; clicking Blocked isolates other blocked or vetoed tasks, keeping URL query parameters in sync.",
        anchor: "#summary",
        buildSpecimen: () =>
          mk("div", { class: "lc-summary-strip" }, [
            mk("div", { class: "lc-summary-item" }, [mk("span", { class: "lc-summary-value lc-mono" }, ["1"]), mk("span", { class: "lc-summary-label" }, ["Needs human"])]),
            mk("div", { class: "lc-summary-item" }, [mk("span", { class: "lc-summary-value lc-mono" }, ["2"]), mk("span", { class: "lc-summary-label" }, ["Ongoing"])]),
            mk("div", { class: "lc-summary-item" }, [mk("span", { class: "lc-summary-value lc-mono" }, ["6"]), mk("span", { class: "lc-summary-label" }, ["Open"])]),
          ]),
        buildMini: () => mk("span", { class: "lc-count", "data-tone": "accent" }, ["6 Open"]),
      },
      {
        id: "rattorney.task-card",
        project: "rattorney",
        kind: "leaf",
        coreComponent: "lc-card-ticket",
        name: "Task Tickets & Sub-views",
        summary: "Multi-ply cardstock tickets with short IDs, verification checks, blocker counts, and Launch queue checkboxes.",
        explanation:
          "Each task renders as a cardstock ticket showing project, short ID (t-…), readiness state, and verification progress. Switch between Cards, Board, and Table inside the filter bar, or press / to jump straight into the filter search box.",
        anchor: "#tickets-view",
        buildSpecimen: () =>
          mk("article", { class: "lc-card is-compact" }, [
            mk("div", { class: "lc-card-head" }, [mk("h4", {}, ["t-a13232 · Unify UI guides"]), badge("READY", "st-aligned")]),
            mk("p", { class: "lc-small-print" }, ["rattorney · 2 verification checks · 0 blockers"]),
          ]),
        buildMini: () => badge("READY", "st-aligned"),
      },
      {
        id: "rattorney.detail-drawer",
        project: "rattorney",
        kind: "leaf",
        coreComponent: "lc-drawer",
        name: "Detail & Quotapus Drawers",
        summary: "Slide-out inspector for task lineage, narrow CSRF-guarded handoff actions, session timelines, and the Quotapus advisor.",
        explanation:
          "Click any task to inspect its description, structured handoff, dependency chain, notes, and folded technical metadata. Inside the Structured Handoff section you can hand back to an agent, edit target host or resume time, or clear a handoff while active leases remain fenced; all other task writes stay CLI/MCP-only.",
        anchor: "#detail-drawer",
        buildSpecimen: () =>
          mk("dl", { class: "lc-fact-list" }, [
            mk("dt", {}, ["Short ID"]),
            mk("dd", { class: "lc-mono" }, ["t-a13232"]),
            mk("dt", {}, ["Predecessors"]),
            mk("dd", {}, ["0 unresolved blockers"]),
            mk("dt", {}, ["Technical"]),
            mk("dd", {}, ["Full ID & worktree folded in lc-disclosure"]),
          ]),
        buildMini: () => mk("span", { class: "lc-meta-chip" }, [mk("strong", {}, ["Drawer"])]),
      },
      {
        id: "rattorney.sync-backend",
        project: "rattorney",
        kind: "leaf",
        coreComponent: "lc-popover",
        name: "Sync & Launch Controls",
        summary: "Top-right Launch composer, Sync/Backend health popover, and Ctrl+K Command Palette.",
        explanation:
          "Use Launch to dispatch queued tasks to a configured coding IDE session. Open Sync to inspect storage backend health, toggle 15-second live auto-refresh, or force an immediate refresh. Press Ctrl+K from anywhere to jump cockpits or switch workspaces.",
        anchor: "#sync-menu-btn",
        buildSpecimen: () =>
          mk("div", { class: "chip-row" }, [
            mk("span", { class: "lc-button lc-button-small", tabindex: "-1" }, ["Launch"]),
            mk("span", { class: "lc-button lc-button-small", tabindex: "-1" }, ["Sync"]),
            mk("span", { class: "lc-dot", "data-tone": "good", "aria-hidden": "true" }),
            mk("kbd", { class: "lc-kbd" }, ["Ctrl+K"]),
          ]),
        buildMini: () => mk("span", { class: "lc-dot", "data-tone": "good", "aria-hidden": "true" }),
      },
    ] as const
  ).map((entry) => [entry.id, entry]),
)
