/**
 * The readable views of a task.
 *
 * They live in their own module because they are a view and not a command: the
 * command group decides what happens to a task, this module decides how a
 * task is read - on the terminal and in the exported file.
 */
import type { OpenHoldSummary } from "../core/model.js"
import { changedStateFields } from "../core/task-history.js"
import type { TaskClassification } from "../core/task-classification.js"
import type { TaskDiff } from "../core/task-diff.js"
import {
  formatMissingStepSummary,
  formatStepCapabilitiesLabel,
  type TaskCapabilityAssessment,
} from "../core/task-focus.js"
import type { Task, TaskBatch, TaskHistory, TaskState, TaskVerificationItem, TaskVersion } from "../core/work-model.js"

/** The checklist of a state of a task, as the Markdown list of its checks. */
function renderChecks(items: TaskVerificationItem[]): string[] {
  if (items.length === 0) return ["- checks: none"]
  const lines = ["- checks:"]
  for (const item of items) {
    const mark = item.status === "passed" ? "x" : item.status === "failed" ? "!" : " "
    const comment = item.comment ? ` — ${item.comment}` : ""
    lines.push(`  - [${mark}] ${item.check} (${item.status})${comment}`)
  }
  return lines
}

/** The state of a task, as the Markdown list of its fields. */
function renderState(state: TaskState, changed: string[]): string[] {
  const lines = [`- title: ${state.title}`, `- status: ${state.status}`]
  if (state.chain) lines.push(`- chain: ${state.chain}`)
  if (state.tags && state.tags.length > 0) lines.push(`- tags: ${state.tags.join(", ")}`)
  lines.push(state.blockedBy.length > 0 ? `- blocked by: ${state.blockedBy.join(", ")}` : "- blocked by: none")
  if (state.conflictsWith?.length) lines.push(`- conflicts with: ${state.conflictsWith.join(", ")}`)
  if (state.handoff) {
    const parts = [`to=${state.handoff.to}`]
    if (state.handoff.host) parts.push(`host=${state.handoff.host}`)
    if (state.handoff.after) parts.push(`after=${state.handoff.after}`)
    lines.push(`- handoff: ${parts.join(" ")} — ${state.handoff.summary}`)
  }
  lines.push(...renderChecks(state.verification))
  if (changed.length > 0) lines.push(`- changed: ${changed.join(", ")}`)
  return lines
}

/**
 * The room plan of a task, as the Markdown list of its facts.
 *
 * The section exists so that a reader sees why a batch task is (not) ready now: the
 * model, the share of the week it expects to use and the windows in which it may run.
 */
function renderRoomPlan(task: Task): string[] {
  const batch = task.batch
  if (!batch) return []
  const lines = ["- model: " + batch.model, `- room estimate: ${batch.roomEstimate}`]
  if (batch.requiresIsolation) lines.push("- requires isolation: true")
  if (!batch.roomPlan) {
    lines.push("- room plan: none")
  } else if (batch.roomPlan.kind === "windows") {
    lines.push("- room plan: windows")
    for (const window of batch.roomPlan.windows ?? []) {
      lines.push(`  - ${window.start} - ${window.end}`)
    }
  } else if (batch.roomPlan.kind === "next-week") {
    lines.push("- room plan: next week")
  } else if (batch.roomPlan.kind === "unconfigured-model") {
    lines.push(`- room plan: unconfigured model (${batch.roomPlan.reason ?? "no reason given"})`)
  } else {
    lines.push(`- room plan: unknown (${batch.roomPlan.reason ?? "no reason given"})`)
  }
  lines.push(`- share left at the claim: ${renderShareLeft(batch.shareLeftAtClaim)}`)
  lines.push(`- share left at the close: ${renderShareLeft(batch.shareLeftAtClose)}`)
  lines.push(`- measured use: ${renderShareLeft(batch.measuredUse)}`)
  return lines
}

/** One reading of the share left, as the text of a line - a reading that failed names its reason. */
function renderShareLeft(reading: TaskBatch["shareLeftAtClaim"]): string {
  if (!reading) return "not read"
  if (reading.state === "unknown") return `unknown (${reading.reason ?? "no reason given"})`
  return `${reading.shareLeft ?? 0}`
}

/**
 * The readable Markdown view of the history of a task.
 *
 * The versions read as a timeline: a version held the task from the change before it
 * until its own time, and the current state holds it from the last change on.
 */
export function renderTaskHistoryMarkdown(history: TaskHistory): string {
  const lines: string[] = [`# History of ${history.title}`, ""]
  lines.push(`- id: ${history.id}`)
  lines.push(`- created: ${history.createdAt}`)
  lines.push(`- versions: ${history.versions.length}`)

  const entries: Array<{ version: TaskVersion; current: boolean }> = [
    ...history.versions.map((version) => ({ version, current: false })),
    { version: history.current, current: true },
  ]

  let previous: TaskState | undefined
  for (const [index, entry] of entries.entries()) {
    const { version, current } = entry
    const changed = previous ? changedStateFields(previous, version) : []
    lines.push("")
    if (current) {
      lines.push(`## Current — since ${version.at}`)
    } else {
      const session = version.session ? `, changed by session ${version.session}` : ""
      lines.push(`## Version ${index + 1} — until ${version.at}${session}`)
    }
    lines.push(...renderState(version, changed))
    if (version.body.trim()) {
      lines.push("- body:", "", version.body.trimEnd())
    }
    previous = version
  }

  return `${lines.join("\n")}\n`
}

/**
 * The readable Markdown view of a task.
 *
 * The time the state of the task now began is named when the caller knows it: a reader
 * that saw the task before can tell whether it changed since that read.
 */
export function renderTaskMarkdown(
  task: Task,
  currentSince?: string,
  classification?: TaskClassification,
  openHolds?: readonly OpenHoldSummary[],
  capabilityAssessment?: TaskCapabilityAssessment,
): string {
  const lines: string[] = [`# ${task.title}`, ""]
  lines.push(`- id: ${task.id}`)
  lines.push(`- status: ${task.status}`)
  if (classification) {
    lines.push(`- effective status: ${classification.effectiveStatus}`)
    if (classification.holdReasons.length > 0) {
      lines.push(`- hold reasons: ${classification.holdReasons.join(", ")}`)
    }
  }
  lines.push(`- project: ${task.project}`)
  if (task.chain) lines.push(`- chain: ${task.chain}`)
  if (task.tags && task.tags.length > 0) lines.push(`- tags: ${task.tags.join(", ")}`)
  if (task.blockedBy.length > 0) lines.push(`- blocked by: ${task.blockedBy.join(", ")}`)
  if (task.conflictsWith?.length) lines.push(`- conflicts with: ${task.conflictsWith.join(", ")}`)
  if (task.claim) {
    lines.push(
      `- claim: session ${task.claim.sessionId} until ${task.claim.leaseExpiresAt} (attempt ${task.claim.attempt})`,
    )
    if (task.claim.worktree) lines.push(`- worktree: ${task.claim.worktree}`)
    if (task.claim.branch) lines.push(`- branch: ${task.claim.branch}`)
  }
  if (task.veto) {
    const vetoReason = task.veto.reason ? ` — ${task.veto.reason}` : ""
    const vetoBy = task.veto.by ? ` by ${task.veto.by}` : ""
    lines.push(`- veto: ${task.veto.at}${vetoBy}${vetoReason}`)
  }
  lines.push(`- created: ${task.createdAt}`)
  lines.push(`- updated: ${task.updatedAt}`)
  if (currentSince) lines.push(`- current since: ${currentSince}`)

  if (task.batch) {
    lines.push("", "## Room plan", "")
    lines.push(...renderRoomPlan(task))
  }

  if (task.handoff) {
    lines.push("", "## Handoff", "")
    lines.push(`- to: ${task.handoff.to}`)
    if (task.handoff.host) lines.push(`- host: ${task.handoff.host}`)
    if (task.handoff.after) lines.push(`- after: ${task.handoff.after}`)
    lines.push(`- summary: ${task.handoff.summary}`)
    lines.push(`- recorded: ${task.handoff.at}`)
    if (task.handoff.fromSession) lines.push(`- from session: ${task.handoff.fromSession}`)
  }

  if (task.links && task.links.length > 0) {
    lines.push("", "## External links", "")
    for (const link of task.links) {
      const statePart = link.state ? ` (${link.state})` : ""
      lines.push(`- [${link.kind}] ${link.label}${statePart}: ${link.url} (key: ${link.key}, updated ${link.updatedAt})`)
    }
  }

  if (openHolds && openHolds.length > 0) {
    lines.push("", "## Open holds", "")
    for (const hold of openHolds) {
      lines.push(`- ${hold.operation} (${hold.requestId}, opened ${hold.createdAt})`)
    }
  }

  if (task.wakeUp) {
    lines.push("", "## Wake-up trigger", "")
    if (task.wakeUp.after) lines.push(`- after: ${task.wakeUp.after}`)
    if (task.wakeUp.cue) {
      if (task.wakeUp.cue.paths?.length) lines.push(`- cue paths: ${task.wakeUp.cue.paths.join(", ")}`)
      if (task.wakeUp.cue.commands?.length) lines.push(`- cue commands: ${task.wakeUp.cue.commands.join(", ")}`)
      if (task.wakeUp.cue.keywords?.length) lines.push(`- cue keywords: ${task.wakeUp.cue.keywords.join(", ")}`)
      if (task.wakeUp.cue.projects?.length) lines.push(`- cue projects: ${task.wakeUp.cue.projects.join(", ")}`)
    }
    if (task.wakeUp.snoozedUntil) lines.push(`- snoozed until: ${task.wakeUp.snoozedUntil}`)
  }

  if (task.taskFocus && task.taskFocus.length > 0) {
    lines.push("", "## Task focus", "")
    for (let i = 0; i < task.taskFocus.length; i += 1) {
      const step = task.taskFocus[i]
      const mark = step.status === "completed" ? "x" : step.status === "active" ? ">" : step.status === "skipped" ? "-" : " "
      const caps = formatStepCapabilitiesLabel(step)
      const capBlock = caps ? ` [${caps}]` : ""
      const reqEv = step.requiredEvidence ? ` (required evidence: ${step.requiredEvidence})` : ""
      const note = step.evidence ? ` — ${step.evidence}` : step.skipReason ? ` — skipped: ${step.skipReason}` : ""
      lines.push(`- [${mark}] #${i + 1} ${step.label} (${step.status})${capBlock}${reqEv}${note}`)
    }
    if (capabilityAssessment && !capabilityAssessment.available) {
      lines.push("")
      for (const entry of capabilityAssessment.missing) {
        lines.push(`- WARNING: ${formatMissingStepSummary(entry)}`)
      }
      if (capabilityAssessment.reassignmentHint) {
        lines.push(`- ${capabilityAssessment.reassignmentHint}`)
      }
    }
  }

  lines.push("", "## Verification", "")
  if (task.verification.length === 0) {
    lines.push("_No checks recorded._")
  } else {
    for (const item of task.verification) {
      const mark = item.status === "passed" ? "x" : item.status === "failed" ? "!" : " "
      const comment = item.comment ? ` — ${item.comment}` : ""
      lines.push(`- [${mark}] ${item.check} (${item.status})${comment}`)
    }
  }

  if (task.notes.length > 0) {
    lines.push("", "## Notes", "")
    for (const note of task.notes) {
      const kind = note.kind ? ` (${note.kind})` : ""
      const decisionMeta =
        note.kind === "decision" && note.approvalId && note.contentHash
          ? ` [approval=${note.approvalId}, sha256=${note.contentHash}]`
          : ""
      const repeat = note.count && note.count > 1
        ? ` (${note.count} times, last repeat ${note.lastRepeatAt ?? note.at})`
        : ""
      lines.push(`- ${note.at}${kind}${decisionMeta}${repeat}: ${note.text}`)
    }
  }

  if (task.commits.length > 0) {
    lines.push("", "## Commits", "")
    for (const sha of task.commits) lines.push(`- ${sha}`)
  }

  if (task.requestIds.length > 0) {
    lines.push("", "## Requests", "")
    for (const id of task.requestIds) lines.push(`- ${id}`)
  }

  if (task.body.trim()) {
    lines.push("", "## Body", "", task.body.trimEnd())
  }

  return `${lines.join("\n")}\n`
}

/**
 * The values of the changed fields of a diff, as the Markdown list of its fields.
 *
 * Only the fields the diff names are printed: a diff is a small answer, and the fields
 * that did not change are not part of it.
 */
function renderDiffValues(diff: TaskDiff): string[] {
  const current = diff.current
  const lines: string[] = []
  if (current.title !== undefined) lines.push(`- title: ${current.title}`)
  if (current.status !== undefined) lines.push(`- status: ${current.status}`)
  if (current.chain !== undefined) lines.push(`- chain: ${current.chain}`)
  if (current.tags !== undefined) {
    lines.push(current.tags.length > 0 ? `- tags: ${current.tags.join(", ")}` : "- tags: none")
  }
  if (current.blockedBy !== undefined) {
    lines.push(current.blockedBy.length > 0 ? `- blocked by: ${current.blockedBy.join(", ")}` : "- blocked by: none")
  }
  if (current.conflictsWith !== undefined) {
    lines.push(current.conflictsWith.length > 0 ? `- conflicts with: ${current.conflictsWith.join(", ")}` : "- conflicts with: none")
  }
  if (diff.changedFields.includes("handoff")) {
    if (current.handoff) {
      const parts = [`to=${current.handoff.to}`]
      if (current.handoff.host) parts.push(`host=${current.handoff.host}`)
      if (current.handoff.after) parts.push(`after=${current.handoff.after}`)
      lines.push(`- handoff: ${parts.join(" ")} — ${current.handoff.summary}`)
    } else {
      lines.push("- handoff: cleared")
    }
  }
  if (current.verification !== undefined) lines.push(...renderChecks(current.verification))
  if (current.body !== undefined) lines.push("- body:", "", current.body.trimEnd())
  return lines
}

/**
 * The readable Markdown view of the diff of a task.
 *
 * The view names the time the diff is measured against, the fields that changed, their
 * values now, and the changes after that time in the order they happened.
 */
export function renderTaskDiffMarkdown(diff: TaskDiff): string {
  const lines: string[] = [`# Changes of ${diff.title}`, ""]
  lines.push(`- id: ${diff.id}`)
  lines.push(`- since: ${diff.since}`)
  lines.push(`- current since: ${diff.currentSince}`)
  lines.push(diff.changedFields.length > 0 ? `- changed: ${diff.changedFields.join(", ")}` : "- changed: none")

  lines.push("", "## The values now", "")
  const values = renderDiffValues(diff)
  lines.push(...(values.length > 0 ? values : ["_No field changed._"]))

  lines.push("", "## The changes after that time", "")
  if (diff.changes.length === 0) {
    lines.push("_No change after that time._")
  } else {
    for (const change of diff.changes) {
      const session = change.session ? `, session ${change.session}` : ""
      const fields = change.fields.length > 0 ? change.fields.join(", ") : "no field"
      lines.push(`- ${change.at}${session}: ${fields}`)
    }
  }

  return `${lines.join("\n")}\n`
}

/** The Markdown export of a task - the file that carries the whole record. */
export function renderTaskExport(task: Task): string {
  const front = [
    "---",
    `id: ${task.id}`,
    `title: ${JSON.stringify(task.title)}`,
    `status: ${task.status}`,
    `project: ${task.project}`,
    ...(task.chain ? [`chain: ${task.chain}`] : []),
    ...(task.tags && task.tags.length > 0 ? [`tags: [${task.tags.join(", ")}]`] : []),
    `created: ${task.createdAt}`,
    `updated: ${task.updatedAt}`,
    ...(task.closedAt ? [`closed: ${task.closedAt}`] : []),
    ...(task.resolution ? [`resolution: ${task.resolution}`] : []),
    "---",
    "",
  ]
  return `${front.join("\n")}${renderTaskMarkdown(task)}`
}
