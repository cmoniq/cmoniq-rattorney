import { el, formatRelativeTime, makeMetaChip, makeStatusTag, toneForStatus } from "./element.js"
import type { FilterState } from "./filters.js"
import type { TaskOverviewItem, TaskStatus } from "./types.js"

const ACTIVE_LANES: readonly (readonly [TaskStatus, string])[] = [
  ["backlog", "Backlog"],
  ["open", "Open"],
  ["ongoing", "Ongoing"],
  ["blocked", "Blocked"],
]

const TERMINAL_STATUSES = new Set<TaskStatus>(["resolved", "declined", "dropped", "superseded"])

function makeBoardCard(
  item: TaskOverviewItem,
  selectedTaskId: string,
  nowMs: number,
  onSelectTask: (taskId: string) => void,
): HTMLButtonElement {
  const card = el("button", "lc-card is-compact board-card")
  card.type = "button"
  card.dataset.taskId = item.id
  if (item.status === "blocked") card.dataset.tone = "bad"
  else if (item.claimActive) card.dataset.tone = "accent"
  else if (item.isReady) card.dataset.tone = "good"
  if (selectedTaskId === item.id || selectedTaskId === item.shortId) {
    card.setAttribute("aria-current", "true")
  }

  const top = el("div", "board-card-top")
  top.appendChild(el("span", "lc-mono", item.shortId))
  const projBadge = el("span", "lc-kind-badge is-quiet", item.project)
  projBadge.dataset.kind = "system"
  top.appendChild(projBadge)
  card.appendChild(top)

  card.appendChild(el("strong", "board-card-title", item.title))

  const chips = el("div", "chip-row")
  if (TERMINAL_STATUSES.has(item.status)) chips.appendChild(makeStatusTag(item.status))
  if (item.isReady) chips.appendChild(makeMetaChip("Ready", "good"))
  if (item.claimActive) chips.appendChild(makeMetaChip("Claimed", "accent"))
  if (item.chain) chips.appendChild(makeMetaChip(item.chain, item.isAuditPlan ? "other" : undefined))
  if (item.batch) chips.appendChild(makeMetaChip(item.batch.model, item.batch.readyNow ? "good" : "warn"))
  if (item.delivery) chips.appendChild(makeMetaChip(item.delivery.next, "accent", "Stage"))
  if (item.unresolvedBlockersCount > 0) {
    chips.appendChild(makeMetaChip(`${item.unresolvedBlockersCount} blockers`, "bad"))
  }
  if (item.verificationSummary.total > 0) {
    const { passed, total, failed } = item.verificationSummary
    chips.appendChild(
      makeMetaChip(
        failed > 0 ? `${passed}/${total} · ${failed} fail` : `${passed}/${total} checks`,
        failed > 0 ? "bad" : passed === total ? "good" : undefined,
      ),
    )
  }
  if (chips.childElementCount > 0) card.appendChild(chips)

  const foot = el("span", "lc-small-print", `Updated ${formatRelativeTime(item.updatedAt, nowMs)}`)
  card.appendChild(foot)

  card.addEventListener("click", () => onSelectTask(item.id))
  return card
}

/** Render the Status Board columns (active lanes + collapsible terminal tasks). */
export function renderTaskBoard(
  lanesContainer: HTMLElement,
  terminalFold: HTMLDetailsElement,
  terminalSummary: HTMLElement,
  terminalGrid: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  state: FilterState,
  onSelectTask: (taskId: string) => void,
): void {
  lanesContainer.replaceChildren()
  const nowMs = Date.now()

  for (const [status, title] of ACTIVE_LANES) {
    const laneTasks = tasks.filter((item) => item.status === status)
    const panel = el("section", "lc-panel")
    panel.setAttribute("aria-label", `${title} tasks`)

    const head = el("div", "lc-panel-head")
    const titleWrap = el("div", "chip-row")
    const dot = el("span", "lc-dot")
    dot.dataset.tone = toneForStatus(status)
    titleWrap.appendChild(dot)
    titleWrap.appendChild(el("h2", "", title))
    head.appendChild(titleWrap)
    const count = el("span", "lc-count", String(laneTasks.length))
    if (laneTasks.length > 0) count.dataset.tone = toneForStatus(status)
    head.appendChild(count)
    panel.appendChild(head)

    const body = el("div", "lc-panel-body board-lane-body")
    if (laneTasks.length === 0) {
      body.appendChild(el("p", "lc-small-print", `No ${title.toLowerCase()} tasks.`))
    } else {
      for (const item of laneTasks) {
        body.appendChild(makeBoardCard(item, state.selectedTaskId, nowMs, onSelectTask))
      }
    }
    panel.appendChild(body)
    lanesContainer.appendChild(panel)
  }

  const terminalTasks = tasks.filter((item) => TERMINAL_STATUSES.has(item.status))
  terminalGrid.replaceChildren()
  if (terminalTasks.length === 0) {
    terminalFold.hidden = true
    return
  }

  terminalFold.hidden = false
  terminalSummary.textContent = `Terminal tasks (${terminalTasks.length} resolved / closed)`
  const explicitlyFilteringTerminal = [...state.statuses].some((status) => TERMINAL_STATUSES.has(status))
  if (explicitlyFilteringTerminal) terminalFold.open = true

  for (const item of terminalTasks) {
    terminalGrid.appendChild(makeBoardCard(item, state.selectedTaskId, nowMs, onSelectTask))
  }
}
