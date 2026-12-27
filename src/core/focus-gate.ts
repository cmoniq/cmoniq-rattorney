import { existsSync, realpathSync } from "node:fs"
import { tmpdir } from "node:os"
import {
  formatFocusMenu,
  readShellText,
  shellWords,
  splitShellCommands,
  unwrapInvocation,
  type AbilityCatalog,
  type WorkFocus,
} from "@cmoniq/cmoniq-ide-adapter"
import { shellEffects } from "./checkout-effects.js"
import { isInsideDir } from "./checkout-guard.js"
import { isRequestInProgress, type MessageRecord } from "./model.js"
import type { FocusUnloadReason, TaskFocusLock } from "./task-focus.js"

/**
 * Pure write-time focus gate and refusal/reminder builders (SRQ-RAT-175).
 *
 * Enforces focus only at write time on real work boundaries (unfocused open request, request
 * rollover after closing focused requests, or claiming a non-taskFocus task), leaving reads,
 * requirement lookups, and pure chat turns ungated while treating active SRQ-RAT-182 task-focus
 * locks as fresh.
 */

/** Outcome of evaluating whether a detected write has a valid session focus. */
export type FocusGateVerdict =
  | { readonly allowed: true }
  | {
      readonly allowed: false
      readonly kind: "missing" | "stale"
      readonly reason: string
    }

/** Pure inputs to the write-time session focus gate. */
export interface FocusWriteGateInput {
  /** Whether request-contract gating is active (`features.requests !== false`). */
  readonly enabled: boolean
  /** Machine ability catalog (`abilities.json`); undefined disables the gate cleanly. */
  readonly catalog: AbilityCatalog | undefined
  /** Open in-progress request ids on the governing message. */
  readonly openRequestIds: readonly string[]
  /** Recorded session focus from the work-focus state directory, if any. */
  readonly focus: WorkFocus | undefined
  /** Active SRQ-RAT-182 task-focus lower-bound lock, if any. */
  readonly taskFocusLock: TaskFocusLock | undefined
  /** Conversation session id named in actionable refusals. */
  readonly sessionId: string
  /** Optional record of the task/step transition that unloaded the session focus. */
  readonly unloadReason?: FocusUnloadReason
}

/** Open in-progress request ids on a governing message record. */
export function openInProgressRequestIds(record: MessageRecord | undefined): string[] {
  if (!record) return []
  return record.requests.filter(isRequestInProgress).map((request) => request.id)
}

/**
 * Evaluate whether a detected write satisfies the session focus boundary (SRQ-RAT-175).
 *
 * Allows immediately when request contracts are disabled, no ability catalog exists, the session
 * has no open in-progress requests (chat/read-only), or an active `taskFocus` lower-bound lock
 * holds. Otherwise requires a recorded focus naming at least one open request of the session.
 */
export function evaluateFocusWriteGate(input: FocusWriteGateInput): FocusGateVerdict {
  if (!input.enabled || !input.catalog || input.openRequestIds.length === 0) {
    return { allowed: true }
  }
  if (input.taskFocusLock !== undefined) {
    return { allowed: true }
  }
  if (!input.focus || input.focus.requests.length === 0) {
    return {
      allowed: false,
      kind: "missing",
      reason: buildFocusRefusal("missing", input.sessionId, input.openRequestIds, input.catalog, input.unloadReason),
    }
  }
  const openSet = new Set(input.openRequestIds)
  const coversOpen = input.focus.requests.some((id) => openSet.has(id))
  if (!coversOpen) {
    return {
      allowed: false,
      kind: "stale",
      reason: buildFocusRefusal("stale", input.sessionId, input.openRequestIds, input.catalog),
    }
  }
  return { allowed: true }
}

/** Format a specific refusal headline when focus was automatically unloaded by a task transition. */
function unloadHeadline(reason: FocusUnloadReason): string {
  const taskRef = `${reason.shortId} (${reason.taskId})`
  const stepRef =
    reason.stepIndex !== undefined && reason.stepLabel
      ? `focus step #${reason.stepIndex} (${reason.stepLabel}) on task ${taskRef}`
      : `task ${taskRef}`
  switch (reason.kind) {
    case "step-concluded":
      return `REFUSED: session focus was unloaded when ${stepRef} was concluded.`
    case "step-skipped":
      return `REFUSED: session focus was unloaded when ${stepRef} was skipped.`
    case "task-claimed":
      return `REFUSED: session focus was unloaded when task ${taskRef} was claimed without an active focus step.`
    case "task-released":
      return `REFUSED: session focus was unloaded when ${stepRef} was released.`
    case "task-closed":
      return `REFUSED: session focus was unloaded when ${stepRef} was closed.`
  }
}

/** System temporary roots (`/tmp` and `os.tmpdir()`, plus resolved realpaths where they exist). */
function systemTempRoots(): string[] {
  const roots = new Set<string>()
  for (const candidate of ["/tmp", tmpdir()]) {
    if (!candidate) continue
    roots.add(candidate)
    try {
      if (existsSync(candidate)) roots.add(realpathSync(candidate))
    } catch {
      // Keep lexical candidate when realpath cannot inspect it.
    }
  }
  return [...roots]
}

const PROCESS_SIGNAL_COMMANDS = new Set(["kill", "killall", "pkill"])

/** Whether a shell command runs a process-signalling command (`kill`/`pkill`/`killall`). */
function runsProcessSignal(command: string): boolean {
  const read = readShellText(command)
  if (!read) return true
  return splitShellCommands(read.text).some((part) => {
    const inv = unwrapInvocation(shellWords(part))
    return inv !== undefined && PROCESS_SIGNAL_COMMANDS.has(inv.name)
  })
}

/**
 * Whether a shell command's detected file writes land exclusively in scratch system temp folders
 * outside the repository and current working directory.
 *
 * Used by the focus write gate (SRQ-RAT-175) so scratch commands (e.g. writing a throwaway snippet
 * under `/tmp` and checking it with a read-only linter) do not trigger false focus refusals while
 * keeping any opaque write, process-signalling command, or write inside `repoRoot`/`dir` strictly gated.
 */
export function isScratchTempOnlyShellWrite(command: string, dir: string, repoRoot: string): boolean {
  if (runsProcessSignal(command)) return false
  const effects = shellEffects(command, dir)
  const tempRoots = systemTempRoots()
  return effects.every((effect) => {
    if (effect.opaque || !effect.path) return false
    if (isInsideDir(effect.path, repoRoot) || isInsideDir(effect.path, dir)) return false
    return tempRoots.some((root) => isInsideDir(effect.path!, root))
  })
}

/** Concrete `focus_work(...)` call snippet matching the catalog's available profiles and handbooks. */
function formatFocusCallSnippet(catalog: AbilityCatalog, sessionId?: string): string {
  const sessionPart = sessionId ? `session: "${sessionId}", ` : ""
  const hasProfiles = Object.keys(catalog.focusProfiles).length > 0
  const abilitiesHint = catalog.abilities.some((ability) => ability.startsWith("target:"))
    ? 'abilities: ["target:...", "domain:..."]'
    : 'abilities: ["domain:..."]'
  return hasProfiles
    ? `focus_work({ ${sessionPart}profile: "<profile>" }) (or ${abilitiesHint} or none: true for trivial edits)`
    : `focus_work({ ${sessionPart}${abilitiesHint} }) (or none: true for trivial edits)`
}

/** Actionable refusal naming `focus_work`, session id, open requests, and the compact catalog menu. */
export function buildFocusRefusal(
  kind: "missing" | "stale",
  sessionId: string,
  openRequestIds: readonly string[],
  catalog: AbilityCatalog,
  unloadReason?: FocusUnloadReason,
): string {
  const headline =
    kind === "missing"
      ? unloadReason
        ? unloadHeadline(unloadReason)
        : "REFUSED: session focus is missing before writing."
      : "REFUSED: session focus is stale (every request it served is closed or superseded by new open requests)."
  const reqs = openRequestIds.join(", ")
  const menu = formatFocusMenu(catalog)
  const callLine = `Call ${formatFocusCallSnippet(catalog, sessionId)} to cover open request(s): ${reqs}.`
  return [headline, callLine, menu].join("\n")
}

/** Compact actionable reminder appended to readings that open requests without setting a focus. */
export function buildFocusReadingReminder(catalog: AbilityCatalog, sessionId?: string): string {
  return `Focus reminder: writes are refused until focus is set. Before editing, call ${formatFocusCallSnippet(catalog, sessionId)}. ${formatFocusMenu(catalog)}`
}
