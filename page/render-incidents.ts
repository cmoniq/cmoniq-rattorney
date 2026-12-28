import { el, makeEmptyIcon } from "./element.js"
import {
  groupIncidentsByProject,
  setAllProjectsCollapsed,
  sliceGroupedIncidents,
  toneForIncidentProjectGroup,
} from "./project-groups.js"
import { groupIncidentsByTag } from "./tag-groups.js"
import {
  renderIncidentTicket,
  type IncidentFilterMode,
  type IncidentOverviewItem,
  type IncidentOverviewResponse,
  type IncidentSeverity,
  type IncidentStatus,
} from "./render-incident-ticket.js"
import {
  makeExpandCollapseButton,
  makeIncidentGroupTally,
  makeProjectFoldCard,
  syncExpandCollapseButton,
  syncFoldCardsOpenState,
} from "./render-project-group.js"
import type { GroupByMode, SiblingCockpits } from "./types.js"

export type {
  IncidentFilterMode,
  IncidentOverviewItem,
  IncidentOverviewResponse,
  IncidentSeverity,
  IncidentStatus,
}

const INCIDENTS_VISIBLE_LIMIT = 60

const FILTER_CHOICES: readonly (readonly [IncidentFilterMode, string])[] = [
  ["active", "Active"],
  ["open", "Open"],
  ["investigating", "Investigating"],
  ["mitigated", "Mitigated"],
  ["resolved", "Resolved"],
  ["all", "All"],
]

function makeCell(label: string, value: number, detail: string, tone?: string): HTMLElement {
  const cell = el("div", "lc-cell")
  if (tone) cell.dataset.tone = tone
  cell.appendChild(el("span", "lc-group-label", label))
  cell.appendChild(el("strong", "lc-cell-value", String(value)))
  cell.appendChild(el("span", "lc-small-print", detail))
  return cell
}

function matchesScope(inc: IncidentOverviewItem, project: string, tag: string, query: string): boolean {
  if (project && inc.project !== project) return false
  if (tag && !inc.tags.includes(tag)) return false
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [inc.id, inc.title, inc.project, inc.severity, inc.status, ...inc.tags, inc.evidence ?? "", inc.rootCause ?? ""]
    .join(" ")
    .toLowerCase()
    .includes(needle)
}

/** Render the read-only Incidents view using the canonical cardstock ticket look (flat or grouped by project/tag). */
export function renderIncidentsView(
  container: HTMLElement,
  data: IncidentOverviewResponse | null,
  filterMode: IncidentFilterMode,
  project: string,
  tag: string,
  query: string,
  groupBy: GroupByMode,
  collapsedProjects: Set<string>,
  collapsedTags: Set<string>,
  cockpits: SiblingCockpits,
  loading: boolean,
  error: string | null,
  callbacks: {
    readonly onFilterChange: (mode: IncidentFilterMode) => void
    readonly onTagChange: (tag: string) => void
    readonly onSelectIncident: (inc: IncidentOverviewItem) => void
    readonly onSelectTask: (taskId: string) => void
    readonly onRetry: () => void
  },
): void {
  container.replaceChildren()
  if (error) {
    const box = el("section", "lc-explain-box")
    box.dataset.tone = "bad"
    box.appendChild(el("strong", "lc-explain-label", "Could not load incidents"))
    box.appendChild(el("p", "", error))
    const retry = el("button", "lc-button lc-button-small", "Retry")
    retry.type = "button"
    retry.addEventListener("click", callbacks.onRetry)
    box.appendChild(retry)
    container.appendChild(box)
    return
  }
  if (!data || loading) {
    const card = el("section", "lc-card is-compact")
    card.appendChild(el("p", "lc-small-print", "Loading incidents…"))
    container.appendChild(card)
    return
  }

  const scoped = data.incidents.filter((inc) => matchesScope(inc, project, tag, query))
  const countByMode: Record<IncidentFilterMode, number> = {
    active: scoped.filter((i) => i.status !== "resolved").length,
    open: scoped.filter((i) => i.status === "open").length,
    investigating: scoped.filter((i) => i.status === "investigating").length,
    mitigated: scoped.filter((i) => i.status === "mitigated").length,
    resolved: scoped.filter((i) => i.status === "resolved").length,
    all: scoped.length,
  }
  const highCrit = scoped.filter((i) => i.status !== "resolved" && (i.severity === "critical" || i.severity === "high")).length

  const kpis = el("div", "analytics-kpis")
  kpis.appendChild(makeCell("Active incidents", countByMode.active, "Open, investigating, or mitigated", countByMode.active > 0 ? "warn" : "good"))
  kpis.appendChild(makeCell("Critical / High", highCrit, "Active high-severity incidents", highCrit > 0 ? "bad" : undefined))
  kpis.appendChild(makeCell("Investigating", countByMode.investigating, `${countByMode.mitigated} mitigated`, countByMode.investigating > 0 ? "open" : undefined))
  kpis.appendChild(makeCell("Resolved", countByMode.resolved, `${scoped.length} matching scope`, "good"))
  container.appendChild(kpis)

  const toolbar = el("div", "analytics-toolbar")
  const pills = el("div", "chip-row")
  for (const [mode, label] of FILTER_CHOICES) {
    const btn = el("button", "lc-choice-pill")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(filterMode === mode))
    btn.appendChild(document.createTextNode(`${label} `))
    btn.appendChild(el("span", "lc-mono", String(countByMode[mode])))
    btn.addEventListener("click", () => callbacks.onFilterChange(mode))
    pills.appendChild(btn)
  }
  toolbar.appendChild(pills)

  const visible = scoped.filter((i) => (filterMode === "all" ? true : filterMode === "active" ? i.status !== "resolved" : i.status === filterMode))
  const toolbarRight = el("div", "chip-row")
  if (groupBy !== "project" && groupBy !== "tag") {
    toolbarRight.appendChild(
      el("span", "lc-small-print", "Select any incident ticket to inspect evidence, root cause, and remediation tasks."),
    )
  }
  toolbar.appendChild(toolbarRight)
  container.appendChild(toolbar)

  if (data.tags.length > 0 || tag) {
    const tagBar = el("div", "analytics-toolbar")
    const tagPills = el("div", "chip-row")
    const allTagBtn = el("button", "lc-choice-pill", "All tags")
    allTagBtn.type = "button"
    allTagBtn.setAttribute("aria-pressed", String(!tag))
    allTagBtn.addEventListener("click", () => callbacks.onTagChange(""))
    tagPills.appendChild(allTagBtn)

    for (const facet of data.tags.slice(0, 12)) {
      const btn = el("button", "lc-choice-pill")
      btn.type = "button"
      btn.setAttribute("aria-pressed", String(tag === facet.name))
      btn.appendChild(document.createTextNode(`${facet.name} `))
      btn.appendChild(el("span", "lc-mono", String(facet.count)))
      btn.addEventListener("click", () => callbacks.onTagChange(tag === facet.name ? "" : facet.name))
      tagPills.appendChild(btn)
    }
    if (tag && !data.tags.slice(0, 12).some((facet) => facet.name === tag)) {
      const customBtn = el("button", "lc-choice-pill")
      customBtn.type = "button"
      customBtn.setAttribute("aria-pressed", "true")
      customBtn.textContent = tag
      customBtn.addEventListener("click", () => callbacks.onTagChange(""))
      tagPills.appendChild(customBtn)
    }
    tagBar.appendChild(tagPills)
    container.appendChild(tagBar)
  }

  if (visible.length === 0) {
    const empty = el("section", "lc-empty-state")
    empty.appendChild(makeEmptyIcon())
    empty.appendChild(el("h2", "", "No incidents match this filter"))
    empty.appendChild(el("p", "lc-small-print", "Switch to All or clear search/project/tag filters to inspect historical incidents."))
    container.appendChild(empty)
    return
  }

  const nowMs = Date.now()
  if (groupBy === "project" || groupBy === "tag") {
    const byTag = groupBy === "tag"
    const collapsedSet = byTag ? collapsedTags : collapsedProjects
    const groupNoun = byTag ? "tag" : "project"
    const allGroups = byTag ? groupIncidentsByTag(visible) : groupIncidentsByProject(visible)
    const sliced = sliceGroupedIncidents(allGroups, INCIDENTS_VISIBLE_LIMIT)
    const visibleGroups = sliced.groups.map((entry) => entry.group.project)

    const stack = el("div", "project-groups-stack")
    let toggleAllBtn: HTMLButtonElement | undefined
    if (visibleGroups.length > 1) {
      toggleAllBtn = makeExpandCollapseButton(visibleGroups, collapsedSet, (shouldCollapse) => {
        setAllProjectsCollapsed(visibleGroups, collapsedSet, shouldCollapse)
        syncFoldCardsOpenState(stack, collapsedSet)
        if (toggleAllBtn !== undefined) {
          syncExpandCollapseButton(toggleAllBtn, visibleGroups, collapsedSet)
        }
      })
      toolbarRight.appendChild(toggleAllBtn)
    }
    toolbarRight.appendChild(
      el(
        "span",
        "lc-small-print",
        `${allGroups.length} ${groupNoun}${allGroups.length === 1 ? "" : "s"} · ${visible.length} incident${visible.length === 1 ? "" : "s"}`,
      ),
    )

    for (const { group, visibleIncidents, totalInGroup } of sliced.groups) {
      const body = el("div", "project-group-content")
      const grid = el("div", "ticket-grid")
      for (const inc of visibleIncidents) {
        grid.appendChild(
          renderIncidentTicket(inc, nowMs, cockpits, {
            onSelectIncident: callbacks.onSelectIncident,
            onSelectTask: callbacks.onSelectTask,
          }),
        )
      }
      body.appendChild(grid)
      if (visibleIncidents.length < totalInGroup) {
        body.appendChild(
          el(
            "p",
            "lc-small-print",
            `Showing ${visibleIncidents.length} of ${totalInGroup} incidents in ${group.project}. Narrow with Search, Project, or Tag filter.`,
          ),
        )
      }

      const countLabel =
        visibleIncidents.length < totalInGroup ? `${visibleIncidents.length}/${totalInGroup}` : String(totalInGroup)
      stack.appendChild(
        makeProjectFoldCard({
          project: group.project,
          headingTag: "h2",
          countLabel,
          tone: toneForIncidentProjectGroup(group),
          tally: makeIncidentGroupTally(group),
          isCollapsed: collapsedSet.has(group.project),
          body,
          onToggle: (collapsed) => {
            if (collapsed) collapsedSet.add(group.project)
            else collapsedSet.delete(group.project)
            if (toggleAllBtn !== undefined) {
              syncExpandCollapseButton(toggleAllBtn, visibleGroups, collapsedSet)
            }
          },
        }),
      )
    }

    container.appendChild(stack)
    if (visible.length > sliced.shownCount) {
      const hiddenNote =
        sliced.hiddenGroupsCount > 0
          ? ` (${sliced.hiddenGroupsCount} more ${groupNoun}${sliced.hiddenGroupsCount === 1 ? "" : "s"} hidden)`
          : ""
      container.appendChild(
        el(
          "p",
          "lc-small-print",
          `Showing top ${sliced.shownCount} of ${visible.length} matching incidents${hiddenNote}. Narrow with Search, Project, or Tag filter.`,
        ),
      )
    }
    return
  }

  const panel = el("section", "lc-panel")
  const head = el("div", "lc-panel-head")
  const titleRow = el("div", "chip-row")
  titleRow.appendChild(el("h2", "", "Incidents"))
  titleRow.appendChild(el("span", "lc-count", String(visible.length)))
  head.appendChild(titleRow)
  head.appendChild(el("span", "lc-small-print", filterMode === "active" ? "Active incidents" : `Status: ${filterMode}`))
  panel.appendChild(head)

  const panelBody = el("div", "lc-panel-body")
  const grid = el("div", "ticket-grid")
  for (const inc of visible.slice(0, INCIDENTS_VISIBLE_LIMIT)) {
    grid.appendChild(
      renderIncidentTicket(inc, nowMs, cockpits, {
        onSelectIncident: callbacks.onSelectIncident,
        onSelectTask: callbacks.onSelectTask,
      }),
    )
  }
  panelBody.appendChild(grid)
  if (visible.length > INCIDENTS_VISIBLE_LIMIT) {
    panelBody.appendChild(
      el(
        "p",
        "lc-small-print",
        `Showing top ${INCIDENTS_VISIBLE_LIMIT} of ${visible.length} matching incidents. Narrow with Search or Project filter.`,
      ),
    )
  }
  panel.appendChild(panelBody)
  container.appendChild(panel)
}
