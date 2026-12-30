import { makeAbilityChip, makeCockpitLink, makeRequirementBadge, sessionStudioUrl } from "./cockpit-urls.js"
import {
  el,
  formatTimestamp,
  makeMetaChip,
  makeStatusTag,
  telemetryClassForFocusStep,
  telemetryClassForVerification,
  toneForNoteKind,
} from "./element.js"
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

export function renderVerificationSection(task: TaskDetail): HTMLElement {
  const sum = task.verificationSummary
  const { section } = makeDrawerSection("Verification Checklist", `${sum.passed}/${sum.total}`)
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
