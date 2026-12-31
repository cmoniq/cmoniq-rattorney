import { makeAbilityChip, makeCockpitLink, makeRequirementBadge, sessionStudioUrl } from "./cockpit-urls.js"
import {
  el,
  formatPercent,
  formatTimestamp,
  makeMetaChip,
  makeStatusTag,
  telemetryClassForFocusStep,
  toneForNoteKind,
} from "./element.js"
import { isTerminalTaskStatus } from "./filters.js"
import { makeCliCopyRow } from "./handoff-client.js"
import type { SiblingCockpits, TaskDetail } from "./types.js"

export function makeDrawerSection(title: string, countText?: string): { section: HTMLElement; head: HTMLElement } {
  const section = el("section", "drawer-section")
  const head = el("div", "drawer-section-head")
  head.appendChild(el("h3", "lc-group-label", title))
  if (countText) head.appendChild(el("span", "lc-count", countText))
  section.appendChild(head)
  return { section, head }
}

export function addDrawerFact(dl: HTMLDListElement, label: string, value: string | HTMLElement, mono = false): void {
  dl.appendChild(el("dt", "", label))
  const dd = el("dd", mono ? "lc-mono" : "")
  if (typeof value === "string") dd.textContent = value
  else dd.appendChild(value)
  dl.appendChild(dd)
}

export function renderFocusSection(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement | undefined {
  if (!task.taskFocus || task.taskFocus.length === 0) return undefined
  const sum = task.taskFocusSummary
  const { section } = makeDrawerSection(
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

export function renderVetoSection(
  task: TaskDetail,
  onToast?: (message: string, tone?: "good" | "bad" | "accent") => void,
): HTMLElement | undefined {
  if (!task.veto) return undefined
  const { section } = makeDrawerSection("Developer Veto")
  const card = el("div", "lc-card is-compact lc-attn-primary")
  card.dataset.tone = "bad"
  const dl = el("dl", "lc-fact-list")
  addDrawerFact(dl, "Recorded", formatTimestamp(task.veto.at), true)
  if (task.veto.by) addDrawerFact(dl, "By", task.veto.by)
  if (task.veto.reason) addDrawerFact(dl, "Reason", task.veto.reason)
  card.appendChild(dl)
  if (!isTerminalTaskStatus(task.status)) {
    const cli = el("div", "handoff-action-area")
    cli.appendChild(
      el(
        "p",
        "lc-small-print launch-hint",
        `Vetoes stay fenced from the browser UI. Clear via full-access API: DELETE /supervise/tasks/${task.shortId}/veto`,
      ),
    )
    cli.appendChild(makeCliCopyRow("Inspect task in CLI", `rattorney task show ${task.shortId}`, onToast))
    card.appendChild(cli)
  }
  section.appendChild(card)
  return section
}

export function renderWakeUpSection(
  task: TaskDetail,
  onToast?: (message: string, tone?: "good" | "bad" | "accent") => void,
): HTMLElement | undefined {
  if (!task.wakeUp) return undefined
  const { section } = makeDrawerSection("Wake-up Trigger")
  const dl = el("dl", "lc-fact-list")
  if (task.wakeUp.after) addDrawerFact(dl, "After", task.wakeUp.after, true)
  if (task.wakeUp.snoozedUntil) addDrawerFact(dl, "Snoozed until", task.wakeUp.snoozedUntil, true)
  const cue = task.wakeUp.cue
  if (cue?.projects?.length) addDrawerFact(dl, "Cue projects", cue.projects.join(", "), true)
  if (cue?.paths?.length) addDrawerFact(dl, "Cue paths", cue.paths.join(", "), true)
  if (cue?.commands?.length) addDrawerFact(dl, "Cue commands", cue.commands.join(", "), true)
  if (cue?.keywords?.length) addDrawerFact(dl, "Cue keywords", cue.keywords.join(", "))
  section.appendChild(dl)
  if (!isTerminalTaskStatus(task.status)) {
    const cli = el("details", "lc-disclosure")
    cli.appendChild(el("summary", "", "Snooze via CLI"))
    const cliBody = el("div", "lc-disclosure-body cli-copy-list")
    cliBody.appendChild(
      makeCliCopyRow("Snooze wake-up", `rattorney task snooze ${task.shortId} --until YYYY-MM-DD`, onToast),
    )
    if (task.wakeUp.snoozedUntil) {
      cliBody.appendChild(makeCliCopyRow("Clear snooze", `rattorney task snooze ${task.shortId} --clear`, onToast))
    }
    cli.appendChild(cliBody)
    section.appendChild(cli)
  }
  return section
}

export function renderBatchSection(task: TaskDetail): HTMLElement | undefined {
  if (!task.batch) return undefined
  const { section } = makeDrawerSection("Batch & Room Plan")
  const dl = el("dl", "lc-fact-list")
  addDrawerFact(dl, "Model", task.batch.model, true)
  addDrawerFact(dl, "Weekly estimate", formatPercent(task.batch.roomEstimate), true)
  addDrawerFact(dl, "Window ready", task.batchReadyNow ? "Yes (current 5h window)" : "No")
  if (task.batch.roomPlan) {
    addDrawerFact(dl, "Plan kind", task.batch.roomPlan.kind, true)
    if (task.batch.roomPlan.reason) addDrawerFact(dl, "Plan note", task.batch.roomPlan.reason)
    if (task.batch.roomPlan.windows && task.batch.roomPlan.windows.length > 0) {
      const windowsText = task.batch.roomPlan.windows
        .map((win) => `${formatTimestamp(win.start)} → ${formatTimestamp(win.end)}`)
        .join("\n")
      addDrawerFact(dl, "Windows", windowsText, true)
    }
  }
  if (task.batch.shareLeftAtClaim) {
    addDrawerFact(dl, "Share at claim", formatPercent(task.batch.shareLeftAtClaim.shareLeft), true)
  }
  if (task.batch.shareLeftAtClose) {
    addDrawerFact(dl, "Share at close", formatPercent(task.batch.shareLeftAtClose.shareLeft), true)
  }
  if (task.batch.measuredUse) {
    addDrawerFact(dl, "Measured use", formatPercent(task.batch.measuredUse.shareLeft), true)
  }
  section.appendChild(dl)
  return section
}

export function renderDeliverySection(task: TaskDetail): HTMLElement | undefined {
  if (!task.delivery) return undefined
  const { section } = makeDrawerSection("Delivery Checkpoint")
  const card = el("div", "lc-card is-compact")
  if (task.delivery.unknown) card.dataset.tone = "bad"
  else if (task.delivery.retryRefresh) card.dataset.tone = "warn"
  const dl = el("dl", "lc-fact-list")
  addDrawerFact(dl, "Next step", task.delivery.next, true)
  if (task.delivery.host) addDrawerFact(dl, "Host", task.delivery.host, true)
  if (task.delivery.headSha) addDrawerFact(dl, "Head SHA", task.delivery.headSha, true)
  if (task.delivery.landedSha) addDrawerFact(dl, "Landed SHA", task.delivery.landedSha, true)
  if (task.delivery.retryRefresh) addDrawerFact(dl, "Refresh retry", "Waiting for Wotter refresh")
  if (task.delivery.unknown) addDrawerFact(dl, "Publication", "Uncertain — verify remote before retry")
  card.appendChild(dl)
  section.appendChild(card)
  return section
}

export function renderRequirementsSection(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement | undefined {
  if (!task.requirements || task.requirements.length === 0) return undefined
  const { section } = makeDrawerSection("Linked Requirements")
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

export function renderNotesSection(task: TaskDetail): HTMLElement | undefined {
  if (task.notes.length === 0) return undefined
  const { section } = makeDrawerSection("Notes", String(task.notes.length))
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

export function renderHistoryAndCommits(task: TaskDetail, cockpits: SiblingCockpits): HTMLElement | undefined {
  const hasCommits = task.commits.length > 0
  const hasRequests = task.requestIds.length > 0
  const hasSuperseded = Boolean(task.supersededAttempts && task.supersededAttempts.length > 0)
  const hasVersions = Boolean(task.versions && task.versions.length > 0)
  if (!hasCommits && !hasRequests && !hasSuperseded && !hasVersions) return undefined

  const { section } = makeDrawerSection("Traceability & History")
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
