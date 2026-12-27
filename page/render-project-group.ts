import { el } from "./element.js"
import {
  areAllProjectsCollapsed,
  type ProjectIncidentGroup,
  type ProjectTaskGroup,
  type ProjectTaskGroupMode,
} from "./project-groups.js"
import type { MemoryTagGroup } from "./tag-groups.js"

function appendTallyPart(tally: HTMLElement, text: string, tone?: string): void {
  const span = el("span", "", text)
  if (tone !== undefined) span.dataset.tone = tone
  tally.appendChild(span)
}

/** Build a compact `.lc-tally` status summary for a project task group header. */
export function makeTaskGroupTally(group: ProjectTaskGroup, mode: ProjectTaskGroupMode): HTMLElement {
  const tally = el("div", "lc-tally")
  if (mode === "closed") {
    if (group.resolvedCount > 0) appendTallyPart(tally, `${group.resolvedCount} resolved`, "good")
    if (group.otherClosedCount > 0) appendTallyPart(tally, `${group.otherClosedCount} closed other`, "other")
    return tally
  }

  if (group.blockedCount > 0) appendTallyPart(tally, `${group.blockedCount} blocked`, "bad")
  if (group.ongoingCount > 0) appendTallyPart(tally, `${group.ongoingCount} ongoing`, "warn")
  if (group.readyCount > 0) appendTallyPart(tally, `${group.readyCount} ready`, "good")
  if (group.openWaitingCount > 0) appendTallyPart(tally, `${group.openWaitingCount} open`, "open")
  if (group.backlogCount > 0) appendTallyPart(tally, `${group.backlogCount} backlog`, "other")
  if (group.resolvedCount > 0) appendTallyPart(tally, `${group.resolvedCount} resolved`, "good")
  if (group.otherClosedCount > 0) appendTallyPart(tally, `${group.otherClosedCount} closed`, "other")
  return tally
}

/** Build a compact `.lc-tally` status summary for a project incident group header. */
export function makeIncidentGroupTally(group: ProjectIncidentGroup): HTMLElement {
  const tally = el("div", "lc-tally")
  if (group.highOrCriticalActiveCount > 0) {
    appendTallyPart(tally, `${group.highOrCriticalActiveCount} high/crit`, "bad")
  }
  if (group.openCount > 0) appendTallyPart(tally, `${group.openCount} open`, "bad")
  if (group.investigatingCount > 0) appendTallyPart(tally, `${group.investigatingCount} investigating`, "warn")
  if (group.mitigatedCount > 0) appendTallyPart(tally, `${group.mitigatedCount} mitigated`, "open")
  if (group.resolvedCount > 0) appendTallyPart(tally, `${group.resolvedCount} resolved`, "good")
  return tally
}

/** Build a compact `.lc-tally` status summary for a memory tag group header. */
export function makeMemoryTagTally(group: MemoryTagGroup): HTMLElement {
  const tally = el("div", "lc-tally")
  if (group.activeCount > 0) appendTallyPart(tally, `${group.activeCount} active`, "accent")
  if (group.supersededCount > 0) appendTallyPart(tally, `${group.supersededCount} superseded`, "other")
  return tally
}

/** Synchronize an Expand all / Collapse all button label with the current collapse state. */
export function syncExpandCollapseButton(
  button: HTMLButtonElement,
  projects: readonly string[],
  collapsedProjects: ReadonlySet<string>,
): void {
  const allCollapsed = areAllProjectsCollapsed(projects, collapsedProjects)
  button.textContent = allCollapsed ? "Expand all" : "Collapse all"
  button.setAttribute(
    "aria-label",
    allCollapsed ? "Expand all groups" : "Collapse all groups",
  )
}

/** Build an Expand all / Collapse all button for grouped views (callers only mount when > 1 project). */
export function makeExpandCollapseButton(
  projects: readonly string[],
  collapsedProjects: ReadonlySet<string>,
  onToggleAll: (shouldCollapse: boolean) => void,
): HTMLButtonElement {
  const btn = el("button", "lc-button lc-button-small project-collapse-all-btn")
  btn.type = "button"
  syncExpandCollapseButton(btn, projects, collapsedProjects)
  btn.addEventListener("click", () => {
    const shouldCollapse = !areAllProjectsCollapsed(projects, collapsedProjects)
    onToggleAll(shouldCollapse)
  })
  return btn
}

export interface ProjectFoldCardOptions {
  readonly project: string
  readonly headingTag: "h2" | "h3"
  readonly countLabel: string
  readonly tone?: string
  readonly tally: HTMLElement
  readonly isCollapsed: boolean
  readonly extraClass?: string
  readonly body: HTMLElement
  readonly onToggle: (collapsed: boolean) => void
}

/**
 * Render a collapsible Ligne Claire `<details class="lc-fold-card">` for one project group.
 * Keeps `<summary>` free of nested interactive controls for clean keyboard and screen-reader semantics.
 */
export function makeProjectFoldCard(options: ProjectFoldCardOptions): HTMLDetailsElement {
  const classes = ["lc-fold-card", "project-group-fold", options.extraClass ?? ""].filter(Boolean).join(" ")
  const fold = el("details", classes)
  fold.dataset.project = options.project
  const initialOpen = !options.isCollapsed
  fold.open = initialOpen

  const summary = el("summary", "project-group-summary")
  const main = el("span", "lc-section-head project-group-summary-main")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  if (options.tone !== undefined) dot.dataset.tone = options.tone
  main.appendChild(dot)

  const heading = el(options.headingTag, "project-group-title", options.project)
  main.appendChild(heading)

  const count = el("span", "lc-count", options.countLabel)
  if (options.tone !== undefined) count.dataset.tone = options.tone
  main.appendChild(count)
  summary.appendChild(main)

  if (options.tally.childElementCount > 0) {
    const meta = el("span", "project-group-summary-meta")
    meta.appendChild(options.tally)
    summary.appendChild(meta)
  }

  fold.appendChild(summary)

  const bodyWrap = el("div", "lc-fold-card-body project-group-body")
  bodyWrap.appendChild(options.body)
  fold.appendChild(bodyWrap)

  // Guard against async initial `toggle` event fired by browsers when `fold.open = true` is set before mount.
  let lastOpen = initialOpen
  fold.addEventListener("toggle", () => {
    if (fold.open === lastOpen) return
    lastOpen = fold.open
    options.onToggle(!fold.open)
  })

  return fold
}

/** Sync every mounted `.project-group-fold` `<details>` inside `container` with `collapsedProjects`. */
export function syncFoldCardsOpenState(
  container: HTMLElement,
  collapsedProjects: ReadonlySet<string>,
): void {
  for (const fold of container.querySelectorAll<HTMLDetailsElement>("details.project-group-fold[data-project]")) {
    const project = fold.dataset.project
    if (project === undefined) continue
    const shouldBeOpen = !collapsedProjects.has(project)
    if (fold.open !== shouldBeOpen) fold.open = shouldBeOpen
  }
}
