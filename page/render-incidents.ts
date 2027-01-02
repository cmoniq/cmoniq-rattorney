import { el, makeEmptyIcon, makeLoadingState } from "./element.js"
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
import { makeOverviewSectionHead } from "./render-overview-needs-rows.js"
import {
  makeExpandCollapseButton,
  makeIncidentGroupTally,
  makeProjectFoldCard,
  syncExpandCollapseButton,
  syncFoldCardsOpenState,
} from "./render-project-group.js"
import { makeStructureIcon } from "./structure-icons.js"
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

function makeCue(label: string, tone?: string): HTMLElement {
  const item = el("span", "lc-cue-item")
  if (tone) {
    const dot = el("span", "lc-dot")
    dot.setAttribute("aria-hidden", "true")
    dot.dataset.tone = tone
    item.appendChild(dot)
  }
  item.appendChild(el("span", "", label))
  return item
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
    container.appendChild(makeLoadingState("Loading incidents…"))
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

  const summary = el("section", "lc-cue-strip is-quiet")
  summary.setAttribute("aria-label", "Incidents summary")
  const cueRow = el("div", "chip-row")
  cueRow.appendChild(makeCue(`${countByMode.active} active`, countByMode.active > 0 ? "warn" : "good"))
  if (highCrit > 0) cueRow.appendChild(makeCue(`${highCrit} critical / high`, "bad"))
  if (countByMode.investigating > 0) cueRow.appendChild(makeCue(`${countByMode.investigating} investigating`, "open"))
  if (countByMode.mitigated > 0) cueRow.appendChild(makeCue(`${countByMode.mitigated} mitigated`, "open"))
  cueRow.appendChild(makeCue(`${countByMode.resolved} resolved`, "good"))
  summary.appendChild(cueRow)
  container.appendChild(summary)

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
  toolbar.appendChild(toolbarRight)
  container.appendChild(toolbar)

  if (data.tags.length > 1 || tag) {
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

  const renderGrid = (items: readonly IncidentOverviewItem[]): HTMLDivElement => {
    const grid = el("div", "ticket-grid")
    for (const inc of items) {
      grid.appendChild(
        renderIncidentTicket(inc, nowMs, cockpits, {
          onSelectIncident: callbacks.onSelectIncident,
          onSelectTask: callbacks.onSelectTask,
        }),
      )
    }
    return grid
  }

  if (filterMode === "all") {
    const activeItems = visible.filter((i) => i.status !== "resolved")
    const resolvedItems = visible.filter((i) => i.status === "resolved")
    if (activeItems.length > 0) {
      const activeSec = el("section", "overview-column-group")
      activeSec.appendChild(
        makeOverviewSectionHead({
          title: "Active incidents",
          count: activeItems.length,
          countTone: activeItems.some((i) => i.severity === "critical" || i.severity === "high") ? "bad" : undefined,
        }),
      )
      activeSec.appendChild(renderGrid(activeItems.slice(0, INCIDENTS_VISIBLE_LIMIT)))
      container.appendChild(activeSec)
    }
    if (resolvedItems.length > 0) {
      const fold = el("details", "lc-rat-stale task-status-fold")
      fold.open = activeItems.length === 0
      const foldSum = el("summary", "lc-rat-stale-summary")
      const lead = el("span", "lc-rat-stale-lead")
      lead.appendChild(makeStructureIcon("incident"))
      lead.appendChild(el("strong", "", "Resolved incidents"))
      lead.appendChild(el("span", "lc-count", String(resolvedItems.length)))
      lead.appendChild(el("span", "lc-small-print", "Historical record — folded below active incidents"))
      foldSum.appendChild(lead)
      fold.appendChild(foldSum)
      const foldBody = el("div", "lc-rat-stale-body")
      foldBody.appendChild(renderGrid(resolvedItems.slice(0, INCIDENTS_VISIBLE_LIMIT)))
      fold.appendChild(foldBody)
      container.appendChild(fold)
    }
    return
  }

  const labelByMode: Record<IncidentFilterMode, string> = {
    active: "Active incidents",
    open: "Open incidents",
    investigating: "Investigating",
    mitigated: "Mitigated",
    resolved: "Resolved incidents",
    all: "Incidents",
  }
  const section = el("section", "overview-column-group")
  section.appendChild(
    makeOverviewSectionHead({
      title: labelByMode[filterMode],
      count: visible.length,
      countTone:
        filterMode !== "resolved" && visible.some((i) => i.severity === "critical" || i.severity === "high")
          ? "bad"
          : undefined,
    }),
  )
  section.appendChild(renderGrid(visible.slice(0, INCIDENTS_VISIBLE_LIMIT)))
  if (visible.length > INCIDENTS_VISIBLE_LIMIT) {
    section.appendChild(
      el(
        "p",
        "lc-small-print",
        `Showing top ${INCIDENTS_VISIBLE_LIMIT} of ${visible.length} matching incidents. Narrow with Search or Project filter.`,
      ),
    )
  }
  container.appendChild(section)
}
