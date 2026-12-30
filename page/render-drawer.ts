import { makeCockpitLink, projectReqcoonUrl, sessionStudioUrl, targetStudioUrl } from "./cockpit-urls.js"
import {
  el,
  formatPercent,
  formatTimestamp,
  labelForHoldReason,
  makeEffectiveStatusTag,
  makeMetaChip,
  makeStatusTag,
  toneForHoldReason,
} from "./element.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderDrawerLaunchSection } from "./launch-controls.js"
import {
  addDrawerFact as addFact,
  makeDrawerSection as makeSection,
  renderFocusSection,
  renderHistoryAndCommits,
  renderNotesSection,
  renderRequirementsSection,
  renderVerificationSection,
} from "./render-drawer-sections.js"
import { getSpecialChainSpec } from "./special-chains.js"
import type { SiblingCockpits, TaskDetail, TaskRef } from "./types.js"

function renderTaskRefList(
  refs: readonly TaskRef[],
  onSelectTask: (taskId: string) => void,
): HTMLUListElement {
  const ul = el("ul", "lc-row-list")
  for (const ref of refs) {
    const li = el("li")
    const btn = el("button", "lc-row")
    btn.type = "button"
    const main = el("span", "lc-row-main")
    main.appendChild(el("span", "lc-row-name", ref.title))
    main.appendChild(el("span", "lc-row-detail", ref.shortId))
    btn.appendChild(main)
    btn.appendChild(
      ref.effectiveStatus && ref.effectiveStatus !== "closed"
        ? makeEffectiveStatusTag(ref.effectiveStatus)
        : makeStatusTag(ref.status),
    )
    btn.addEventListener("click", () => onSelectTask(ref.id))
    li.appendChild(btn)
    ul.appendChild(li)
  }
  return ul
}

function renderOverviewSection(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement {
  const { section } = makeSection("Overview")
  const dl = el("dl", "lc-fact-list")
  const reqcoonProjHref = projectReqcoonUrl(cockpits, task.project)
  const studioTargetHref = targetStudioUrl(cockpits, task.project)
  if (reqcoonProjHref || studioTargetHref) {
    const row = el("div", "chip-row")
    row.appendChild(el("span", "lc-mono", task.project))
    if (reqcoonProjHref) row.appendChild(makeCockpitLink(reqcoonProjHref, "Reqcoon", `Open ${task.project} in Reqcoon Cockpit`))
    if (studioTargetHref) row.appendChild(makeCockpitLink(studioTargetHref, "Handbook", `Open ${task.project} handbook in Rizzstructions Studio`))
    addFact(dl, "Project", row)
  } else {
    addFact(dl, "Project", task.project, true)
  }
  if (task.chain) {
    const special = getSpecialChainSpec(task.chain)
    if (special) {
      const row = el("div", "chip-row")
      const badge = el("span", "lc-kind-badge is-quiet", special.badge)
      badge.dataset.kind = special.kind
      row.appendChild(badge)
      row.appendChild(makeMetaChip(task.chain, special.tone))
      addFact(dl, "Chain", row)
    } else {
      addFact(dl, "Chain", task.chain, true)
    }
  }
  if (task.tags && task.tags.length > 0) {
    const tagRow = el("div", "chip-row")
    for (const tag of task.tags) {
      tagRow.appendChild(makeMetaChip(tag, undefined, "Tag"))
    }
    addFact(dl, "Tags", tagRow)
  }
  if (task.holdReasons.length > 0) {
    const reasonRow = el("div", "chip-row")
    for (const reason of task.holdReasons) {
      reasonRow.appendChild(makeMetaChip(labelForHoldReason(reason), toneForHoldReason(reason)))
    }
    addFact(dl, "Classification", reasonRow)
  } else {
    addFact(dl, "Classification", task.effectiveStatus)
  }
  if (task.effectiveStatus !== "closed" && task.effectiveStatus !== task.status) {
    addFact(dl, "Stored status", task.status, true)
  }
  addFact(
    dl,
    "Readiness",
    task.leaseExpired ? "Reclaimable (lease expired)" : task.isReady ? "Ready now" : "Not ready",
  )
  if (task.resolution) addFact(dl, "Resolution", task.resolution)
  addFact(dl, "Created", formatTimestamp(task.createdAt), true)
  addFact(dl, "Updated", formatTimestamp(task.updatedAt), true)
  if (task.closedAt) addFact(dl, "Closed", formatTimestamp(task.closedAt), true)
  section.appendChild(dl)

  const branch = task.branch ?? task.claim?.branch ?? task.delivery?.branch
  const worktree = task.worktree ?? task.claim?.worktree ?? task.delivery?.worktree
  const tech = el("details", "lc-disclosure")
  tech.appendChild(el("summary", "", "Technical details"))
  const techBody = el("div", "lc-disclosure-body")
  const techDl = el("dl", "lc-fact-list")
  addFact(techDl, "Full ID", task.id, true)
  if (branch) addFact(techDl, "Branch", branch, true)
  if (worktree) addFact(techDl, "Worktree", worktree, true)
  techBody.appendChild(techDl)
  tech.appendChild(techBody)
  section.appendChild(tech)
  return section
}

function renderVetoSection(task: TaskDetail): HTMLElement | undefined {
  if (!task.veto) return undefined
  const { section } = makeSection("Developer Veto")
  const card = el("div", "lc-card is-compact")
  card.dataset.tone = "bad"
  const dl = el("dl", "lc-fact-list")
  addFact(dl, "Recorded", formatTimestamp(task.veto.at), true)
  if (task.veto.by) addFact(dl, "By", task.veto.by)
  if (task.veto.reason) addFact(dl, "Reason", task.veto.reason)
  card.appendChild(dl)
  section.appendChild(card)
  return section
}

function renderHandoffSection(task: TaskDetail): HTMLElement | undefined {
  if (!task.handoff) return undefined
  const { section } = makeSection("Structured Handoff")
  const card = el("div", "lc-card is-compact")
  card.dataset.tone = task.handoff.to === "human" ? "bad" : "warn"
  const dl = el("dl", "lc-fact-list")
  addFact(dl, "Next actor", task.handoff.to, true)
  addFact(dl, "Summary", task.handoff.summary)
  if (task.handoff.host) addFact(dl, "Target host", task.handoff.host, true)
  if (task.handoff.after) addFact(dl, "Earliest resume", task.handoff.after, true)
  addFact(dl, "Recorded", formatTimestamp(task.handoff.at), true)
  if (task.handoff.fromSession) addFact(dl, "From session", task.handoff.fromSession, true)
  card.appendChild(dl)
  section.appendChild(card)
  return section
}

function renderWakeUpSection(task: TaskDetail): HTMLElement | undefined {
  if (!task.wakeUp) return undefined
  const { section } = makeSection("Wake-up Trigger")
  const dl = el("dl", "lc-fact-list")
  if (task.wakeUp.after) addFact(dl, "After", task.wakeUp.after, true)
  if (task.wakeUp.snoozedUntil) addFact(dl, "Snoozed until", task.wakeUp.snoozedUntil, true)
  const cue = task.wakeUp.cue
  if (cue?.projects?.length) addFact(dl, "Cue projects", cue.projects.join(", "), true)
  if (cue?.paths?.length) addFact(dl, "Cue paths", cue.paths.join(", "), true)
  if (cue?.commands?.length) addFact(dl, "Cue commands", cue.commands.join(", "), true)
  if (cue?.keywords?.length) addFact(dl, "Cue keywords", cue.keywords.join(", "))
  section.appendChild(dl)
  return section
}

function renderClaimSection(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement | undefined {
  if (!task.claim) return undefined
  const { section, head } = makeSection(task.claimActive ? "Active Claim" : "Last Claim (Expired)")
  const studioSessionHref = sessionStudioUrl(cockpits, task.claim.sessionId)
  if (studioSessionHref) {
    head.appendChild(makeCockpitLink(studioSessionHref, "Inspect in Studio", `Open claiming session ${task.claim.sessionId} in Rizzstructions Studio`))
  }
  const card = el("div", "lc-card is-compact")
  card.dataset.tone = task.claimActive ? "accent" : "warn"
  const dl = el("dl", "lc-fact-list")
  addFact(dl, "Session", task.claim.sessionId, true)
  addFact(dl, "Attempt", String(task.claim.attempt), true)
  addFact(dl, "Claimed", formatTimestamp(task.claim.claimedAt), true)
  addFact(dl, "Lease ends", formatTimestamp(task.claim.leaseExpiresAt), true)
  card.appendChild(dl)
  section.appendChild(card)
  return section
}

function renderBatchSection(task: TaskDetail): HTMLElement | undefined {
  if (!task.batch) return undefined
  const { section } = makeSection("Batch & Room Plan")
  const dl = el("dl", "lc-fact-list")
  addFact(dl, "Model", task.batch.model, true)
  addFact(dl, "Weekly estimate", formatPercent(task.batch.roomEstimate), true)
  addFact(dl, "Window ready", task.batchReadyNow ? "Yes (current 5h window)" : "No")
  if (task.batch.roomPlan) {
    addFact(dl, "Plan kind", task.batch.roomPlan.kind, true)
    if (task.batch.roomPlan.reason) addFact(dl, "Plan note", task.batch.roomPlan.reason)
    if (task.batch.roomPlan.windows && task.batch.roomPlan.windows.length > 0) {
      const windowsText = task.batch.roomPlan.windows
        .map((win) => `${formatTimestamp(win.start)} → ${formatTimestamp(win.end)}`)
        .join("\n")
      addFact(dl, "Windows", windowsText, true)
    }
  }
  if (task.batch.shareLeftAtClaim) {
    addFact(dl, "Share at claim", formatPercent(task.batch.shareLeftAtClaim.shareLeft), true)
  }
  if (task.batch.shareLeftAtClose) {
    addFact(dl, "Share at close", formatPercent(task.batch.shareLeftAtClose.shareLeft), true)
  }
  if (task.batch.measuredUse) {
    addFact(dl, "Measured use", formatPercent(task.batch.measuredUse.shareLeft), true)
  }
  section.appendChild(dl)
  return section
}

function renderDeliverySection(task: TaskDetail): HTMLElement | undefined {
  if (!task.delivery) return undefined
  const { section } = makeSection("Delivery Checkpoint")
  const card = el("div", "lc-card is-compact")
  if (task.delivery.unknown) card.dataset.tone = "bad"
  else if (task.delivery.retryRefresh) card.dataset.tone = "warn"
  const dl = el("dl", "lc-fact-list")
  addFact(dl, "Next step", task.delivery.next, true)
  if (task.delivery.host) addFact(dl, "Host", task.delivery.host, true)
  if (task.delivery.headSha) addFact(dl, "Head SHA", task.delivery.headSha, true)
  if (task.delivery.landedSha) addFact(dl, "Landed SHA", task.delivery.landedSha, true)
  if (task.delivery.retryRefresh) addFact(dl, "Refresh retry", "Waiting for Wotter refresh")
  if (task.delivery.unknown) addFact(dl, "Publication", "Uncertain — verify remote before retry")
  card.appendChild(dl)
  section.appendChild(card)
  return section
}

/** Populate the task detail drawer with the enriched task record. */
export function renderTaskDetailDrawer(
  headBadges: HTMLElement,
  titleEl: HTMLElement,
  bodyEl: HTMLElement,
  task: TaskDetail,
  onSelectTask: (taskId: string) => void,
  cockpits: SiblingCockpits = {},
  launcher?: TaskLaunchController,
): void {
  headBadges.replaceChildren()
  headBadges.appendChild(el("span", "lc-mono", task.shortId))
  headBadges.appendChild(
    task.effectiveStatus === "closed"
      ? makeStatusTag(task.status)
      : makeEffectiveStatusTag(task.effectiveStatus),
  )
  if (task.effectiveStatus !== "closed" && task.effectiveStatus !== task.status) {
    headBadges.appendChild(makeMetaChip(task.status, "other", "Stored"))
  }
  const proj = el("span", "lc-kind-badge is-quiet", task.project)
  proj.dataset.kind = "system"
  headBadges.appendChild(proj)
  if (task.veto) headBadges.appendChild(makeMetaChip("Vetoed", "bad"))
  if (task.leaseExpired) headBadges.appendChild(makeMetaChip("Lease expired", "warn"))
  else if (task.effectiveStatus === "open") headBadges.appendChild(makeMetaChip("Ready", "good"))

  titleEl.textContent = task.title
  bodyEl.replaceChildren()

  const launch = renderDrawerLaunchSection(task, launcher)
  if (launch) bodyEl.appendChild(launch)
  const veto = renderVetoSection(task)
  if (veto) bodyEl.appendChild(veto)
  const handoff = renderHandoffSection(task)
  if (handoff) bodyEl.appendChild(handoff)
  bodyEl.appendChild(renderOverviewSection(task, cockpits))
  const wakeUp = renderWakeUpSection(task)
  if (wakeUp) bodyEl.appendChild(wakeUp)
  const claim = renderClaimSection(task, cockpits)
  if (claim) bodyEl.appendChild(claim)
  const batch = renderBatchSection(task)
  if (batch) bodyEl.appendChild(batch)
  const delivery = renderDeliverySection(task)
  if (delivery) bodyEl.appendChild(delivery)
  const focus = renderFocusSection(task, cockpits)
  if (focus) bodyEl.appendChild(focus)
  bodyEl.appendChild(renderVerificationSection(task))

  if (task.predecessors.length > 0 || task.blocks.length > 0) {
    const { section } = makeSection("Dependencies")
    if (task.predecessors.length > 0) {
      section.appendChild(el("p", "lc-small-print", `Blocked by (${task.predecessors.length})`))
      section.appendChild(renderTaskRefList(task.predecessors, onSelectTask))
    }
    if (task.blocks.length > 0) {
      section.appendChild(el("p", "lc-small-print", `Blocks (${task.blocks.length})`))
      section.appendChild(renderTaskRefList(task.blocks, onSelectTask))
    }
    bodyEl.appendChild(section)
  }

  const reqs = renderRequirementsSection(task, cockpits)
  if (reqs) bodyEl.appendChild(reqs)

  if (task.body.trim().length > 0) {
    const { section } = makeSection("Body")
    const pre = el("pre", "lc-text-well is-wrapped")
    pre.textContent = task.body
    section.appendChild(pre)
    bodyEl.appendChild(section)
  }

  const notes = renderNotesSection(task)
  if (notes) bodyEl.appendChild(notes)

  const trace = renderHistoryAndCommits(task, cockpits)
  if (trace) bodyEl.appendChild(trace)
}
