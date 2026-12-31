import { makeCockpitLink, projectReqcoonUrl, sessionStudioUrl, targetStudioUrl } from "./cockpit-urls.js"
import {
  el,
  formatTimestamp,
  labelForHoldReason,
  makeEffectiveStatusTag,
  makeMetaChip,
  makeStatusTag,
  toneForHoldReason,
} from "./element.js"
import { renderHandoffDrawerSection } from "./handoff-actions.js"
import { renderManualUnblockSection } from "./handoff-respond.js"
import { toQueuedTask, type TaskLaunchController } from "./ide-launch.js"
import { renderDrawerLaunchSection } from "./launch-controls.js"
import { getActiveDispatcher, type LaunchDispatcherInfo } from "./launch-types.js"
import { isAutonomousSupervisorSession } from "./live-task-relation.js"
import {
  addDrawerFact as addFact,
  makeDrawerSection as makeSection,
  renderBatchSection,
  renderDeliverySection,
  renderFocusSection,
  renderHistoryAndCommits,
  renderNotesSection,
  renderRequirementsSection,
  renderVetoSection,
  renderWakeUpSection,
} from "./render-drawer-sections.js"
import { phaseLabel, type LiveSessionGroup } from "./render-request-ticket.js"
import { renderInteractiveVerificationSection } from "./render-verification-section.js"
import { renderExternalLinksDrawerSection } from "./render-links.js"
import { getSpecialChainSpec } from "./special-chains.js"
import type { SiblingCockpits, TaskDetail, TaskDetailResponse, TaskRef } from "./types.js"

export interface TaskDrawerExtraOptions {
  readonly localHost?: string
  readonly knownHosts?: readonly string[]
  readonly liveSession?: LiveSessionGroup
  readonly onOpenSession?: (sessionId: string) => void
  readonly onViewInLive?: (sessionId: string) => void
  readonly onResumeSession?: (sessionId: string, ide?: string) => void
  readonly onTaskUpdated?: (detail: TaskDetailResponse, message: string) => void
  readonly onToast?: (message: string, tone?: "good" | "bad" | "accent") => void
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
    const detailParts = [ref.shortId]
    if (ref.verificationSummary && ref.verificationSummary.total > 0) {
      detailParts.push(`Checks ${ref.verificationSummary.passed}/${ref.verificationSummary.total}`)
    }
    if (ref.resolution && ref.resolution !== ref.status) detailParts.push(ref.resolution)
    main.appendChild(el("span", "lc-row-detail", detailParts.join(" · ")))
    btn.appendChild(main)
    const right = el("span", "chip-row")
    if (ref.verificationSummary && ref.verificationSummary.total > 0) {
      right.appendChild(
        makeMetaChip(
          `${ref.verificationSummary.passed}/${ref.verificationSummary.total}`,
          ref.verificationSummary.failed > 0 ? "bad" : ref.verificationSummary.passed === ref.verificationSummary.total ? "good" : "warn",
        ),
      )
    }
    right.appendChild(
      ref.effectiveStatus && ref.effectiveStatus !== "closed"
        ? makeEffectiveStatusTag(ref.effectiveStatus)
        : makeStatusTag(ref.status),
    )
    btn.appendChild(right)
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

function renderClaimSection(
  task: TaskDetail,
  cockpits: SiblingCockpits,
  extra: TaskDrawerExtraOptions,
  dispatcher?: LaunchDispatcherInfo,
): HTMLElement | undefined {
  if (!task.claim) return undefined
  const { section, head } = makeSection(task.claimActive ? "Active Claim" : "Last Claim (Expired)")
  const liveSes = extra.liveSession
  if (liveSes) {
    const leadPhase = liveSes.requests[0]?.phase
    const liveLabel =
      liveSes.needsAttentionCount > 0
        ? `Live · ${leadPhase ? phaseLabel(leadPhase) : "Needs you"}`
        : "Live · Working"
    head.appendChild(makeMetaChip(liveLabel, liveSes.needsAttentionCount > 0 ? "bad" : "good"))
  } else if (isAutonomousSupervisorSession(task.claim.sessionId, dispatcher)) {
    head.appendChild(makeMetaChip(dispatcher ? `${dispatcher.label} runner` : "Batch runner", "open"))
  } else if (task.claimActive) {
    head.appendChild(makeMetaChip("Not in local Live", "other"))
  }
  const studioSessionHref = sessionStudioUrl(cockpits, task.claim.sessionId)
  if (studioSessionHref) {
    head.appendChild(makeCockpitLink(studioSessionHref, "Studio", `Open claiming session ${task.claim.sessionId} in Rizzstructions Studio`))
  }
  const card = el("div", "lc-card is-compact")
  card.dataset.tone = task.claimActive ? "accent" : "warn"
  const dl = el("dl", "lc-fact-list")
  const claimSid = task.claim.sessionId
  if (extra.onOpenSession) {
    const sesRow = el("div", "chip-row")
    const loadBtn = el(
      "button",
      "lc-button lc-button-small lc-mono",
      claimSid.length > 22 ? `${claimSid.slice(0, 18)}…` : claimSid,
    )
    loadBtn.type = "button"
    loadBtn.title = `Open session timeline for ${claimSid}`
    loadBtn.dataset.action = "claim-open-session"
    loadBtn.addEventListener("click", () => extra.onOpenSession?.(claimSid))
    sesRow.appendChild(loadBtn)
    if (liveSes && extra.onViewInLive) {
      const viewLiveBtn = el("button", "lc-button lc-button-small", "View in Live")
      viewLiveBtn.type = "button"
      viewLiveBtn.dataset.action = "claim-view-live"
      viewLiveBtn.addEventListener("click", () => extra.onViewInLive?.(claimSid))
      sesRow.appendChild(viewLiveBtn)
    }
    if (liveSes?.ide && extra.onResumeSession) {
      const resumeBtn = el("button", "lc-button lc-button-small", `Resume in ${liveSes.ide}`)
      resumeBtn.type = "button"
      resumeBtn.addEventListener("click", () => extra.onResumeSession?.(claimSid, liveSes.ide))
      sesRow.appendChild(resumeBtn)
    }
    addFact(dl, "Session", sesRow)
  } else {
    addFact(dl, "Session", claimSid, true)
  }
  addFact(dl, "Attempt", String(task.claim.attempt), true)
  addFact(dl, "Claimed", formatTimestamp(task.claim.claimedAt), true)
  addFact(dl, "Lease ends", formatTimestamp(task.claim.leaseExpiresAt), true)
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
  extra: TaskDrawerExtraOptions = {},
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
  if (task.holdReasons.includes("human-handoff")) headBadges.appendChild(makeMetaChip("Needs human", "bad"))
  if (task.leaseExpired) headBadges.appendChild(makeMetaChip("Lease expired", "warn"))
  else if (task.effectiveStatus === "open") headBadges.appendChild(makeMetaChip("Ready", "good"))

  titleEl.textContent = task.title
  bodyEl.replaceChildren()

  const activeDispatcher = getActiveDispatcher(launcher?.getLauncher())
  const handoffOptions = {
    cockpits,
    ...(extra.localHost ?? launcher?.getLocalHost() ? { localHost: extra.localHost ?? launcher?.getLocalHost() } : {}),
    ...(extra.knownHosts ? { knownHosts: extra.knownHosts } : {}),
    ...(activeDispatcher ? { dispatcher: activeDispatcher } : {}),
    ...(extra.onOpenSession ? { onOpenSession: extra.onOpenSession } : {}),
    ...(launcher && launcher.getLauncher()?.enabled !== false
      ? {
          onOpenLaunch: (target: "interactive" | "supervisor", initialSummary?: string) => {
            const queued = toQueuedTask(task)
            const replace =
              !launcher.isSelected(task.id) && launcher.getState().selectedTasks.length === 0
            launcher.openComposer(queued, {
              target,
              replaceSelection: replace,
              ...(initialSummary ? { initialHandoverSummary: initialSummary } : {}),
            })
          },
        }
      : {}),
    ...(extra.onTaskUpdated ? { onTaskUpdated: extra.onTaskUpdated } : {}),
    ...(extra.onToast ? { onToast: extra.onToast } : {}),
  }

  const veto = renderVetoSection(task, extra.onToast)
  if (veto) bodyEl.appendChild(veto)
  const handoff = renderHandoffDrawerSection(task, handoffOptions)
  const manualUnblock = renderManualUnblockSection(task, handoffOptions)
  const blockersPromoted = task.unresolvedBlockers.length > 0
  const blockersSection = blockersPromoted ? (() => {
    const { section } = makeSection("Blocking Predecessors", `${task.unresolvedBlockers.length}/${task.predecessors.length}`)
    section.dataset.promotedBlockers = task.id
    section.appendChild(renderTaskRefList(task.unresolvedBlockers, onSelectTask))
    return section
  })() : undefined

  if (task.handoff && handoff) bodyEl.appendChild(handoff)
  if (manualUnblock) bodyEl.appendChild(manualUnblock)
  if (blockersSection) bodyEl.appendChild(blockersSection)
  if (!task.handoff && handoff) bodyEl.appendChild(handoff)

  const verificationSection = renderInteractiveVerificationSection(task, {
    ...(extra.onTaskUpdated ? { onTaskUpdated: extra.onTaskUpdated } : {}),
  })
  // Put interactive Verification Checklist right beneath Human Handover so human checks sit at the top.
  const verificationPromoted = task.handoff?.to === "human" && task.verification.length > 0
  if (verificationPromoted) bodyEl.appendChild(verificationSection)

  const launch = renderDrawerLaunchSection(task, launcher)
  if (launch) bodyEl.appendChild(launch)
  const externalLinks = renderExternalLinksDrawerSection(task.links, Date.now())
  if (externalLinks) bodyEl.appendChild(externalLinks)
  bodyEl.appendChild(renderOverviewSection(task, cockpits))
  const wakeUp = renderWakeUpSection(task, extra.onToast)
  if (wakeUp) bodyEl.appendChild(wakeUp)
  const claim = renderClaimSection(task, cockpits, extra, activeDispatcher)
  if (claim) bodyEl.appendChild(claim)
  const batch = renderBatchSection(task)
  if (batch) bodyEl.appendChild(batch)
  const delivery = renderDeliverySection(task)
  if (delivery) bodyEl.appendChild(delivery)
  const focus = renderFocusSection(task, cockpits)
  if (focus) bodyEl.appendChild(focus)
  if (!verificationPromoted) bodyEl.appendChild(verificationSection)

  const resolvedPredecessors = blockersPromoted
    ? task.predecessors.filter((pred) => pred.status === "resolved")
    : task.predecessors
  if (resolvedPredecessors.length > 0 || task.blocks.length > 0) {
    const { section } = makeSection("Dependencies")
    if (resolvedPredecessors.length > 0) {
      section.appendChild(
        el(
          "p",
          "lc-small-print",
          blockersPromoted
            ? `Resolved predecessors (${resolvedPredecessors.length})`
            : `Blocked by (${resolvedPredecessors.length})`,
        ),
      )
      section.appendChild(renderTaskRefList(resolvedPredecessors, onSelectTask))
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
