import { existsSync, readFileSync, realpathSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import {
  formatFocusMenu,
  readSessionTargets,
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
 * Pure write-time focus evaluation, project-context carry-over, and advisory builders (SRQ-RAT-175).
 *
 * Interactive writes without optional session focus are allowed with a one-time advisory per work
 * boundary while rizzstructions selects guidance. Reads, requirement lookups, chat-only turns,
 * read-only linters, scratch `/tmp` shell writes, rattorney work tools, and sessions under an
 * active SRQ-RAT-182 task-focus lock receive neither refusal nor advisory.
 */

/** Outcome of evaluating whether a detected write has a valid session focus (SRQ-RAT-175). */
export type FocusGateVerdict =
  | { readonly allowed: true; readonly advisory?: undefined }
  | {
      readonly allowed: true
      readonly kind: "missing" | "stale"
      readonly advisory: string
      readonly boundaryKey: `focus:${string}`
    }

/** Project-handbook ability prefix preserved across safe interactive transitions (SRQ-RAT-175). */
export const TARGET_FOCUS_ABILITY_PATTERN = /^target:/

/** Abilities that carry across consecutive readings of the same work (SRQ-RAT-193). */
export const CARRIED_FOCUS_ABILITY_PATTERN = /^(?:target|domain):/

/** Whether a recorded focus carries at least one project handbook or craft domain. */
export function hasCarriableFocusAbilities(focus: WorkFocus | undefined): boolean {
  return Boolean(focus?.abilities.some((ability) => CARRIED_FOCUS_ABILITY_PATTERN.test(ability)))
}

/**
 * Active `target:<id>` project handbooks already loaded for `sessionId` in the harness status file.
 *
 * Used by `focus_work`, `read_request.focus`, and safe non-`taskFocus` task claims so declaring
 * craft domains or switching plain tasks keeps the session's active project handbook instead of
 * dropping it (SRQ-RAT-175).
 */
export function readActiveSessionTargets(sessionId: string, env: NodeJS.ProcessEnv = process.env): string[] {
  const active = new Set<string>(readSessionTargets(sessionId, env))
  const base = env.XDG_STATE_HOME?.trim() || join(env.HOME?.trim() || homedir(), ".local", "state")
  try {
    const raw = readFileSync(join(base, "opencode", "harness", `${sessionId}.json`), "utf8")
    const parsed = JSON.parse(raw) as { target?: { handbooks?: unknown } }
    const handbooks = parsed.target?.handbooks
    if (Array.isArray(handbooks)) {
      for (const id of handbooks) {
        if (typeof id === "string" && id.trim().length > 0 && id.trim() !== "general") {
          active.add(`target:${id.trim()}`)
        }
      }
    }
  } catch {
    // Ignore absent or unreadable legacy OpenCode status file.
  }
  return [...active]
}

/**
 * Select valid `target:<id>` project handbooks that can safely carry across a non-`taskFocus`
 * task claim (SRQ-RAT-175).
 *
 * Drops non-project abilities and targets absent from the ability catalog. If the claimed task's
 * project has its own `target:<project>` handbook in the catalog, carries only that matching
 * target (returning empty when the prior targets belong to a conflicting project). When the
 * claimed task's project has no dedicated handbook in the catalog (for example a sub-project
 * inside a monorepo handbook), carries the valid existing project handbooks unchanged.
 */
export function extractCarriedProjectTargets(
  candidateAbilities: readonly string[],
  catalogAbilities: readonly string[] | undefined,
  taskProject?: string,
): string[] {
  const catalogSet = catalogAbilities ? new Set(catalogAbilities) : undefined
  const seen = new Set<string>()
  const targets: string[] = []
  for (const ability of candidateAbilities) {
    if (!TARGET_FOCUS_ABILITY_PATTERN.test(ability) || seen.has(ability)) continue
    if (catalogSet && !catalogSet.has(ability)) continue
    seen.add(ability)
    targets.push(ability)
  }
  if (targets.length === 0) return []
  const project = taskProject?.trim()
  if (project && catalogSet) {
    const projectTarget = `target:${project}`
    if (catalogSet.has(projectTarget)) {
      return seen.has(projectTarget) ? [projectTarget] : []
    }
  }
  return targets
}

/** Pure inputs to the write-time session focus evaluation. */
export interface FocusWriteGateInput {
  /** Whether request-contract gating is active (`features.requests !== false`). */
  readonly enabled: boolean
  /** Machine ability catalog (`abilities.json`); undefined disables focus advisories cleanly. */
  readonly catalog: AbilityCatalog | undefined
  /** Open in-progress request ids on the governing message. */
  readonly openRequestIds: readonly string[]
  /** Recorded session focus from the work-focus state directory, if any. */
  readonly focus: WorkFocus | undefined
  /** Active SRQ-RAT-182 task-focus lower-bound lock, if any. */
  readonly taskFocusLock: TaskFocusLock | undefined
  /** Conversation session id named in actionable advisories. */
  readonly sessionId: string
  /** Optional record of the task/step transition that unloaded the session focus. */
  readonly unloadReason?: FocusUnloadReason
  /**
   * True when the write gate refused because no reading is on record yet (`openRequestIds` is
   * empty only because `read_request` has not run yet).
   */
  readonly pendingReading?: boolean
}

/** Open in-progress request ids on a governing message record. */
export function openInProgressRequestIds(record: MessageRecord | undefined): string[] {
  if (!record) return []
  return record.requests.filter(isRequestInProgress).map((request) => request.id)
}

/** Build the deduplication key for a focus advisory on one open-request work boundary. */
function focusBoundaryKey(
  kind: "missing" | "stale",
  openRequestIds: readonly string[],
  unloadReason?: FocusUnloadReason,
): `focus:${string}` {
  const openKey = [...openRequestIds].sort().join(",")
  const unloadPart = unloadReason ? `:${unloadReason.kind}:${unloadReason.at}` : ""
  return `focus:${kind}:${openKey}${unloadPart}`
}

/**
 * Evaluate whether a detected write has an active session focus or needs an advisory (SRQ-RAT-175).
 *
 * Always allows interactive writes (never hard-refusing for missing or stale optional focus).
 * Returns no advisory when request contracts are disabled, no ability catalog exists, the session
 * has no open in-progress requests, an active `taskFocus` lower-bound lock holds, or the recorded
 * focus covers at least one open request. Otherwise returns an advisory naming `focus_work` and
 * the compact catalog menu.
 */
export function evaluateFocusWriteGate(input: FocusWriteGateInput): FocusGateVerdict {
  if (!input.enabled || !input.catalog) {
    return { allowed: true }
  }
  if (input.openRequestIds.length === 0) {
    return { allowed: true }
  }
  if (input.taskFocusLock !== undefined) {
    return { allowed: true }
  }
  if (!input.focus || input.focus.requests.length === 0) {
    return {
      allowed: true,
      kind: "missing",
      advisory: buildFocusAdvisory("missing", input.sessionId, input.openRequestIds, input.catalog, input.unloadReason),
      boundaryKey: focusBoundaryKey("missing", input.openRequestIds, input.unloadReason),
    }
  }
  const openSet = new Set(input.openRequestIds)
  const coversOpen = input.focus.requests.some((id) => openSet.has(id))
  if (!coversOpen) {
    return {
      allowed: true,
      kind: "stale",
      advisory: buildFocusAdvisory("stale", input.sessionId, input.openRequestIds, input.catalog),
      boundaryKey: focusBoundaryKey("stale", input.openRequestIds),
    }
  }
  return { allowed: true }
}

/** Format a specific advisory headline when focus was automatically unloaded by a task transition. */
function unloadAdvisoryHeadline(reason: FocusUnloadReason): string {
  const taskRef = `${reason.shortId} (${reason.taskId})`
  const stepRef =
    reason.stepIndex !== undefined && reason.stepLabel
      ? `focus step #${reason.stepIndex} (${reason.stepLabel}) on task ${taskRef}`
      : `task ${taskRef}`
  switch (reason.kind) {
    case "step-concluded":
      return `Focus advisory: session focus was unloaded when ${stepRef} was concluded; edit allowed while rizzstructions selects guidance.`
    case "step-skipped":
      return `Focus advisory: session focus was unloaded when ${stepRef} was skipped; edit allowed while rizzstructions selects guidance.`
    case "task-claimed":
      return `Focus advisory: session focus was unloaded when task ${taskRef} was claimed without an active focus step; edit allowed while rizzstructions selects guidance.`
    case "task-released":
      return `Focus advisory: session focus was unloaded when ${stepRef} was released; edit allowed while rizzstructions selects guidance.`
    case "task-closed":
      return `Focus advisory: session focus was unloaded when ${stepRef} was closed; edit allowed while rizzstructions selects guidance.`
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
 * Used by the focus write evaluation (SRQ-RAT-175) so scratch commands (e.g. writing a throwaway
 * snippet under `/tmp` and checking it with a read-only linter) emit neither refusal nor advisory.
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

/** Actionable advisory naming `focus_work`, session id, open requests, and the compact catalog menu. */
export function buildFocusAdvisory(
  kind: "missing" | "stale",
  sessionId: string,
  openRequestIds: readonly string[],
  catalog: AbilityCatalog,
  unloadReason?: FocusUnloadReason,
): string {
  const headline =
    kind === "missing"
      ? unloadReason
        ? unloadAdvisoryHeadline(unloadReason)
        : "Focus advisory: optional session focus is not set; edit allowed while rizzstructions selects guidance."
      : "Focus advisory: optional session focus is stale (every request it served is closed or superseded); edit allowed while rizzstructions selects guidance."
  const reqs = openRequestIds.join(", ")
  const menu = formatFocusMenu(catalog)
  const callLine = `Call ${formatFocusCallSnippet(catalog, sessionId)} to load craft guidance for open request(s): ${reqs}.`
  return [headline, callLine, menu].join("\n")
}

/** Compact actionable advisory reminder appended to readings that open requests without setting a focus. */
export function buildFocusReadingReminder(catalog: AbilityCatalog, sessionId?: string): string {
  return `Focus reminder: optional session focus is not set (edits remain allowed while rizzstructions selects guidance). To load specific craft domains or profiles, call ${formatFocusCallSnippet(catalog, sessionId)}. ${formatFocusMenu(catalog)}`
}
