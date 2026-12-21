import type { TaskVerificationItem } from "./work-model.js"

/**
 * The "done when" checklist of a task and the changes an agent may make to it.
 *
 * A check has no synthetic id: the text of the check is its name, so a change names the
 * check by its 1-based index or by its exact text. The functions here are pure - they
 * answer which item a change addresses and what the checklist looks like after it - so
 * that the engine, the command line and the two tools share one rule.
 */

/** The way a caller names the check it wants to change. */
export interface VerificationTarget {
  /** The 1-based index of the check. */
  index?: number
  /** The exact text of the check. */
  check?: string
}

/** Why a change of the checklist was refused. */
type ChecklistRefusal = "invalid-target" | "not-found"

/** The item a change addresses, or the reason the change was refused. */
export type ChecklistLookup =
  | { ok: true; index: number }
  | { ok: false; reason: ChecklistRefusal; detail: string }

/** The checklist after a change, or the reason the change was refused. */
export type ChecklistChange =
  | { ok: true; items: TaskVerificationItem[] }
  | { ok: false; reason: ChecklistRefusal; detail: string }

/**
 * Find the check that a target names.
 *
 * The check is named by its index or by its text - never by both and never by neither.
 * A text that no check carries is refused: the text is the name, and a name that no item
 * has names nothing.
 */
export function findVerificationItem(
  items: readonly TaskVerificationItem[],
  target: VerificationTarget,
  taskId: string,
): ChecklistLookup {
  if (target.index !== undefined && target.check !== undefined) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: "Name the verification item by its index or by its check text, not by both.",
    }
  }
  if (target.index !== undefined) {
    if (!Number.isInteger(target.index) || target.index < 1 || target.index > items.length) {
      return {
        ok: false,
        reason: "not-found",
        detail: `Task ${taskId} has no verification item ${target.index}.`,
      }
    }
    return { ok: true, index: target.index - 1 }
  }
  if (target.check !== undefined) {
    const index = items.findIndex((item) => item.check === target.check)
    if (index < 0) {
      return {
        ok: false,
        reason: "not-found",
        detail: `Task ${taskId} has no verification check "${target.check}".`,
      }
    }
    return { ok: true, index }
  }
  return {
    ok: false,
    reason: "invalid-target",
    detail: "Name the verification item by its 1-based index or by its exact check text.",
  }
}

/**
 * Rename the check that a target names.
 *
 * The rename gives the item a new name and leaves everything else alone: its status, its
 * comment, the notes of the task and its body stay as they are. A new text that another
 * check of the same task already carries is refused - two items with one name cannot be
 * told apart - and so is a new text that is empty.
 */
export function renameVerificationItem(
  items: readonly TaskVerificationItem[],
  target: VerificationTarget,
  newCheck: string,
  taskId: string,
  stamp: string,
): ChecklistChange {
  const lookup = findVerificationItem(items, target, taskId)
  if (!lookup.ok) return lookup

  const text = newCheck.trim()
  if (!text) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Task ${taskId} keeps the text of its check: the new text is empty.`,
    }
  }
  const taken = items.some((item, index) => index !== lookup.index && item.check === text)
  if (taken) {
    return {
      ok: false,
      reason: "invalid-target",
      detail: `Task ${taskId} already carries a check with the text "${text}".`,
    }
  }

  const changed = items.map((item, index) =>
    index === lookup.index ? { ...item, check: text, updatedAt: stamp } : { ...item },
  )
  return { ok: true, items: changed }
}
