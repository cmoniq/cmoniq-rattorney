import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { focusStateDir } from "@cmoniq/cmoniq-ide-adapter"

/** Recorded cause of the last automatic focus unload for a session (for sharper file-write refusals). */
export interface FocusUnloadReason {
  readonly kind: "step-concluded" | "step-skipped" | "task-claimed" | "task-released" | "task-closed"
  readonly taskId: string
  readonly shortId: string
  readonly stepIndex?: number
  readonly stepLabel?: string
  readonly at: string
}

const VALID_UNLOAD_KINDS = new Set<FocusUnloadReason["kind"]>([
  "step-concluded",
  "step-skipped",
  "task-claimed",
  "task-released",
  "task-closed",
])

/** The file recording which task/step last unloaded the session's focus. */
export function focusUnloadFile(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  return join(focusStateDir(env), `${session}.focus-unload.json`)
}

/** Read the last automatic focus unload reason for a session, or `undefined` when absent. */
export function readFocusUnloadReason(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): FocusUnloadReason | undefined {
  let raw: string
  try {
    raw = readFileSync(focusUnloadFile(session, env), "utf8")
  } catch {
    return undefined
  }
  if (!raw.trim()) return undefined
  try {
    const parsed = JSON.parse(raw) as Partial<FocusUnloadReason>
    if (
      typeof parsed.kind !== "string" ||
      !VALID_UNLOAD_KINDS.has(parsed.kind as FocusUnloadReason["kind"]) ||
      typeof parsed.taskId !== "string" ||
      typeof parsed.shortId !== "string" ||
      typeof parsed.at !== "string"
    ) {
      return undefined
    }
    return {
      kind: parsed.kind as FocusUnloadReason["kind"],
      taskId: parsed.taskId,
      shortId: parsed.shortId,
      ...(typeof parsed.stepIndex === "number" ? { stepIndex: parsed.stepIndex } : {}),
      ...(typeof parsed.stepLabel === "string" ? { stepLabel: parsed.stepLabel } : {}),
      at: parsed.at,
    }
  } catch {
    return undefined
  }
}

/** Persist why a task transition unloaded the session's focus so the next file-write refusal names it. */
export function writeFocusUnloadReason(
  session: string,
  reason: FocusUnloadReason,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = focusUnloadFile(session, env)
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, `${JSON.stringify(reason, null, 2)}\n`, "utf8")
}

/** Remove any recorded focus unload reason once the session sets a fresh focus. */
export function clearFocusUnloadReason(
  session: string,
  env: NodeJS.ProcessEnv = process.env,
): void {
  try {
    rmSync(focusUnloadFile(session, env), { force: true })
  } catch {
    // Missing or unreadable marker is already cleared.
  }
}
