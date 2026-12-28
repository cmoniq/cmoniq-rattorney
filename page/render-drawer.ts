import { makeAbilityChip, makeCockpitLink, makeRequirementBadge, projectReqcoonUrl, sessionStudioUrl, targetStudioUrl } from "./cockpit-urls.js"
import { el, formatPercent, formatTimestamp, makeMetaChip, makeStatusTag, telemetryClassForFocusStep, telemetryClassForVerification, toneForNoteKind } from "./element.js"
import type { TaskLaunchController } from "./ide-launch.js"
import { renderDrawerLaunchSection } from "./launch-controls.js"
import { getSpecialChainSpec } from "./special-chains.js"
import type { SiblingCockpits, TaskDetail, TaskRef } from "./types.js"

function makeSection(title: string, countText?: string): { section: HTMLElement; head: HTMLElement } {
  const section = el("section", "drawer-section")
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", title))
  if (countText) head.appendChild(el("span", "lc-count", countText))
  section.appendChild(head)
  return { section, head }
}

function addFact(dl: HTMLDListElement, label: string, value: string | HTMLElement, mono = false): void {
  dl.appendChild(el("dt", "", label))
  const dd = el("dd", mono ? "lc-mono" : "")
  if (typeof value === "string") dd.textContent = value
  else dd.appendChild(value)
  dl.appendChild(dd)
}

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
    btn.appendChild(makeStatusTag(ref.status))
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
  addFact(dl, "Readiness", task.isReady ? "Ready now" : "Not ready")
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

function renderFocusSection(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement | undefined {
  if (!task.taskFocus || task.taskFocus.length === 0) return undefined
  const sum = task.taskFocusSummary
  const { section } = makeSection(
    "Task Focus Steps",
    sum ? `${sum.completed + sum.skipped}/${sum.total}` : String(task.taskFocus.length),
  )
  const ul = el("ul", "lc-row-list")
  task.taskFocus.forEach((step, idx) => {
    const li = el("li", "lc-row")
    const main = el("div", "lc-row-main")
    main.appendChild(el("span", "lc-row-name", `${idx + 1}. ${step.label}`))
    const meta = el("div", "chip-row")
    if (step.profile) meta.appendChild(makeMetaChip(step.profile, "accent", "Profile"))
    for (const ability of step.resolvedAbilities) {
      meta.appendChild(makeAbilityChip(cockpits, ability))
    }
    if (meta.childElementCount > 0) main.appendChild(meta)
    if (step.evidence) main.appendChild(el("span", "lc-small-print", `Evidence: ${step.evidence}`))
    if (step.skipReason) main.appendChild(el("span", "lc-small-print", `Skipped: ${step.skipReason}`))
    li.appendChild(main)
    const tag = el("span", `lc-telemetry-tag ${telemetryClassForFocusStep(step.status)}`)
    tag.appendChild(el("span", "lc-telemetry-led"))
    tag.appendChild(document.createTextNode(step.status))
    li.appendChild(tag)
    ul.appendChild(li)
  })
  section.appendChild(ul)
  return section
}

function renderVerificationSection(task: TaskDetail): HTMLElement {
  const sum = task.verificationSummary
  const { section } = makeSection("Verification Checklist", `${sum.passed}/${sum.total}`)
  if (task.verification.length === 0) {
    section.appendChild(el("p", "lc-small-print", "No verification checks recorded."))
    return section
  }
  const progress = el("div", "lc-progress")
  progress.dataset.tone = sum.failed > 0 ? "bad" : sum.passed === sum.total ? "good" : "accent"
  const bar = el("span")
  bar.style.width = `${Math.round((sum.passed / sum.total) * 100)}%`
  progress.appendChild(bar)
  section.appendChild(progress)

  const ul = el("ul", "lc-row-list")
  task.verification.forEach((item, idx) => {
    const li = el("li", "lc-row")
    const main = el("div", "lc-row-main")
    main.appendChild(el("span", "lc-row-name", `${idx + 1}. ${item.check}`))
    if (item.comment) main.appendChild(el("span", "lc-small-print", item.comment))
    if (item.revision || item.updatedAt) {
      const meta = el("div", "check-meta")
      if (item.revision) meta.appendChild(makeMetaChip(item.revision.slice(0, 12), undefined, "Rev"))
      if (item.updatedAt) meta.appendChild(el("span", "lc-row-detail", formatTimestamp(item.updatedAt)))
      main.appendChild(meta)
    }
    li.appendChild(main)
    const tag = el("span", `lc-telemetry-tag ${telemetryClassForVerification(item.status)}`)
    tag.appendChild(el("span", "lc-telemetry-led"))
    tag.appendChild(document.createTextNode(item.status))
    li.appendChild(tag)
    ul.appendChild(li)
  })
  section.appendChild(ul)
  return section
}

function renderRequirementsSection(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement | undefined {
  if (!task.requirements || task.requirements.length === 0) return undefined
  const { section } = makeSection("Linked Requirements")
  const wrap = el("div", "chip-row")
  for (const ref of task.requirements) {
    for (const id of ref.prqs ?? []) wrap.appendChild(makeRequirementBadge(cockpits, ref.project, "prq", id))
    for (const id of ref.ucs ?? []) wrap.appendChild(makeRequirementBadge(cockpits, ref.project, "uc", id))
    for (const id of ref.srqs ?? []) wrap.appendChild(makeRequirementBadge(cockpits, ref.project, "srq", id))
  }
  if (wrap.childElementCount === 0) return undefined
  section.appendChild(wrap)
  return section
}

function renderNotesSection(task: TaskDetail): HTMLElement | undefined {
  if (task.notes.length === 0) return undefined
  const { section } = makeSection("Notes", String(task.notes.length))
  const list = el("ul", "note-list")
  for (const note of [...task.notes].reverse()) {
    const li = el("li", "lc-card is-compact")
    li.dataset.tone = toneForNoteKind(note.kind)
    const head = el("div", "lc-card-head")
    const chips = el("div", "chip-row")
    chips.appendChild(makeMetaChip(note.kind ?? "info", toneForNoteKind(note.kind)))
    if (note.count && note.count > 1) {
      chips.appendChild(makeMetaChip(`×${note.count}`, "warn"))
    }
    head.appendChild(chips)
    head.appendChild(el("span", "lc-small-print", formatTimestamp(note.lastRepeatAt ?? note.at)))
    li.appendChild(head)
    li.appendChild(el("p", "note-body", note.text))
    list.appendChild(li)
  }
  section.appendChild(list)
  return section
}

function renderHistoryAndCommits(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement | undefined {
  const hasCommits = task.commits.length > 0
  const hasRequests = task.requestIds.length > 0
  const hasSuperseded = Boolean(task.supersededAttempts && task.supersededAttempts.length > 0)
  const hasVersions = Boolean(task.versions && task.versions.length > 0)
  if (!hasCommits && !hasRequests && !hasSuperseded && !hasVersions) return undefined

  const { section } = makeSection("Traceability & History")
  if (hasCommits) {
    const chips = el("div", "chip-row")
    for (const sha of task.commits) chips.appendChild(makeMetaChip(sha.slice(0, 12), undefined, "Commit"))
    section.appendChild(chips)
  }
  if (hasRequests) {
    const chips = el("div", "chip-row")
    for (const reqId of task.requestIds) chips.appendChild(makeMetaChip(reqId, undefined, "Request"))
    section.appendChild(chips)
  }
  if (hasSuperseded && task.supersededAttempts) {
    const ul = el("ul", "lc-row-list")
    for (const entry of task.supersededAttempts) {
      const li = el("li", "lc-row")
      const main = el("div", "lc-row-main")
      main.appendChild(el("span", "lc-row-name", `${entry.commit.slice(0, 10)} → ${entry.replacedBy.slice(0, 10)}`))
      main.appendChild(el("span", "lc-row-detail", `${entry.reason} (${entry.session})`))
      li.appendChild(main)
      ul.appendChild(li)
    }
    section.appendChild(ul)
  }
  if (hasVersions && task.versions) {
    const details = el("details", "lc-disclosure")
    details.appendChild(el("summary", "", `Previous versions (${task.versions.length})`))
    const body = el("div", "lc-disclosure-body")
    const ul = el("ul", "lc-row-list")
    for (const version of [...task.versions].reverse()) {
      const li = el("li", "lc-row")
      const main = el("div", "lc-row-main")
      main.appendChild(el("span", "lc-row-name", version.title))
      main.appendChild(el("span", "lc-row-detail", `${formatTimestamp(version.at)}${version.session ? ` · ${version.session}` : ""}`))
      li.appendChild(main)
      const actions = el("div", "chip-row")
      const verHref = sessionStudioUrl(cockpits, version.session)
      if (verHref) actions.appendChild(makeCockpitLink(verHref, "Studio", `Open session ${version.session} in Rizzstructions Studio`))
      actions.appendChild(makeStatusTag(version.status))
      li.appendChild(actions)
      ul.appendChild(li)
    }
    body.appendChild(ul)
    details.appendChild(body)
    section.appendChild(details)
  }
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
  headBadges.appendChild(makeStatusTag(task.status))
  const proj = el("span", "lc-kind-badge is-quiet", task.project)
  proj.dataset.kind = "system"
  headBadges.appendChild(proj)
  if (task.isReady) headBadges.appendChild(makeMetaChip("Ready", "good"))

  titleEl.textContent = task.title
  bodyEl.replaceChildren()

  const launch = renderDrawerLaunchSection(task, launcher)
  if (launch) bodyEl.appendChild(launch)
  bodyEl.appendChild(renderOverviewSection(task, cockpits))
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
