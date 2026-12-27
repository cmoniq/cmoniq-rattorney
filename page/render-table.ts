import { el, formatRelativeTime, makeMetaChip, makeStatusTag } from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderTaskSelectToggle } from "./launch-controls.js"
import type { TaskOverviewItem } from "./types.js"

function makeChecksCell(item: TaskOverviewItem): HTMLElement {
  const { total, passed, failed } = item.verificationSummary
  if (total === 0) return el("span", "lc-small-print", "—")
  const tally = el("span", "lc-tally")
  const passSpan = el("span", "", `${passed}/${total}`)
  if (passed === total) passSpan.dataset.tone = "good"
  tally.appendChild(passSpan)
  if (failed > 0) {
    const failSpan = el("span", "", `${failed} failed`)
    failSpan.dataset.tone = "bad"
    tally.appendChild(failSpan)
  }
  return tally
}

function makeDepsCell(item: TaskOverviewItem): HTMLElement {
  const wrap = el("div", "chip-row")
  if (item.unresolvedBlockersCount > 0) {
    wrap.appendChild(makeMetaChip(`${item.unresolvedBlockersCount} waiting`, "bad", "Blocked by"))
  } else if (item.blockedBy.length > 0) {
    wrap.appendChild(makeMetaChip(`${item.blockedBy.length} done`, "good", "Predecessors"))
  }
  if (item.blocksCount > 0) {
    wrap.appendChild(makeMetaChip(String(item.blocksCount), "open", "Blocks"))
  }
  if (wrap.childElementCount === 0) {
    wrap.appendChild(el("span", "lc-small-print", "—"))
  }
  return wrap
}

/** Render the dense task ledger table inside `#table-body`. */
export function renderTaskTable(
  tbody: HTMLElement,
  tasks: readonly TaskOverviewItem[],
  selectedTaskId: string,
  onSelectTask: (taskId: string) => void,
  launcher?: TaskLaunchController,
): void {
  tbody.replaceChildren()
  const nowMs = Date.now()

  for (const item of tasks) {
    const tr = el("tr")
    tr.dataset.taskId = item.id
    if (selectedTaskId === item.id || selectedTaskId === item.shortId) {
      tr.setAttribute("aria-current", "true")
    }

    const queueTd = el("td", "task-queue-cell")
    const toggle = !isTerminalTaskStatus(item.status) ? renderTaskSelectToggle(item, launcher, "table") : undefined
    queueTd.appendChild(toggle ?? el("span", "lc-small-print", "—"))
    tr.appendChild(queueTd)

    const idTd = el("td")
    const idBtn = el("button", "lc-text-button lc-mono task-id-btn", item.shortId)
    idBtn.type = "button"
    idBtn.title = item.id
    idBtn.addEventListener("click", () => onSelectTask(item.id))
    idTd.appendChild(idBtn)
    tr.appendChild(idTd)

    const titleTd = el("td")
    const titleCell = el("div", "task-title-cell")
    const titleBtn = el("button", "lc-text-button task-open-btn", item.title)
    titleBtn.type = "button"
    titleBtn.addEventListener("click", () => onSelectTask(item.id))
    titleCell.appendChild(titleBtn)

    const tags = el("div", "chip-row")
    if (item.chain) tags.appendChild(makeMetaChip(item.chain, item.isAuditPlan ? "other" : undefined, "Chain"))
    if (item.batch) {
      tags.appendChild(
        makeMetaChip(item.batch.model, item.batch.readyNow ? "good" : "warn", "Batch"),
      )
    }
    if (item.delivery) {
      tags.appendChild(makeMetaChip(item.delivery.next, "accent", "Stage"))
    }
    if (item.taskFocusSummary) {
      const f = item.taskFocusSummary
      const stepLabel = f.activeStep ? `step ${f.activeStep}/${f.total}` : `${f.completed + f.skipped}/${f.total}`
      tags.appendChild(makeMetaChip(stepLabel, undefined, "Focus"))
    }
    if (item.notesCount > 0) {
      const noteTone = item.latestNote?.kind === "problem" ? "bad" : item.latestNote?.kind === "handoff" ? "warn" : undefined
      tags.appendChild(makeMetaChip(String(item.notesCount), noteTone, "Notes"))
    }
    if (tags.childElementCount > 0) titleCell.appendChild(tags)
    titleTd.appendChild(titleCell)
    tr.appendChild(titleTd)

    const statusTd = el("td")
    const statusWrap = el("div", "status-cell")
    statusWrap.appendChild(makeStatusTag(item.status))
    if (item.isReady) statusWrap.appendChild(makeMetaChip("Ready", "good"))
    if (item.claimActive && item.claim) {
      const leaseChip = makeMetaChip("Claimed", "accent")
      leaseChip.title = `Session ${item.claim.sessionId} · lease until ${item.claim.leaseExpiresAt}`
      statusWrap.appendChild(leaseChip)
    }
    statusTd.appendChild(statusWrap)
    tr.appendChild(statusTd)

    const projTd = el("td")
    const projBadge = el("span", "lc-kind-badge is-quiet", item.project)
    projBadge.dataset.kind = "system"
    projTd.appendChild(projBadge)
    tr.appendChild(projTd)

    const checksTd = el("td")
    checksTd.appendChild(makeChecksCell(item))
    tr.appendChild(checksTd)

    const depsTd = el("td")
    depsTd.appendChild(makeDepsCell(item))
    tr.appendChild(depsTd)

    const updatedTd = el("td")
    const timeEl = el("time", "lc-mono", formatRelativeTime(item.updatedAt, nowMs))
    timeEl.dateTime = item.updatedAt
    timeEl.title = `Updated ${item.updatedAt} · Created ${item.createdAt}`
    updatedTd.appendChild(timeEl)
    tr.appendChild(updatedTd)

    tbody.appendChild(tr)
  }
}
