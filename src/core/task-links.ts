import type { Store } from "../store/types.js"
import { nowIso, nowMs as clockMs } from "./work-clock.js"
import { isTerminalStatus, type Task } from "./work-model.js"
import { checkFence, type WorkOutcome, type WriteOptions } from "./work-outcome.js"
import { writeTask } from "./work-store.js"
import { applyTaskLinksPatch, validateTaskLinkInput, validateTaskLinkKey } from "./task-link-rules.js"

export * from "./task-link-rules.js"

/** Upsert one external link by key on a task, preserving lease fencing on unfinished tasks (`SRQ-RAT-229`). */
export async function upsertTaskLinkRecord(
  store: Store,
  taskId: string,
  rawLink: unknown,
  opts?: WriteOptions & { readonly pathKey?: string },
): Promise<WorkOutcome<Task>> {
  const checked = validateTaskLinkInput(rawLink, opts?.pathKey)
  if (!checked.ok) {
    return { ok: false, reason: "invalid-target", detail: checked.detail, violations: [...checked.violations] }
  }
  const stored = await store.getTask(taskId)
  if (!stored) return { ok: false, reason: "not-found", detail: `Task ${taskId} does not exist.` }
  const existing = stored.value
  const now = clockMs(opts?.now)
  if (!isTerminalStatus(existing.status)) {
    const fence = checkFence(existing, opts, now)
    if (fence) return { ok: false, reason: "fenced", detail: fence }
  }
  const stamp = nowIso(opts?.now)
  const applied = applyTaskLinksPatch(existing.links, { upsertLinks: [checked.link] }, stamp)
  if (!applied.ok) {
    return { ok: false, reason: "invalid-target", detail: applied.detail, violations: [...applied.violations] }
  }
  const next: Task = { ...existing, updatedAt: stamp }
  if (applied.links) next.links = applied.links
  else delete next.links
  return await writeTask(store, next, stored.rev)
}

/** Remove one external link by key from a task, preserving lease fencing on unfinished tasks (`SRQ-RAT-229`). */
export async function removeTaskLinkRecord(
  store: Store,
  taskId: string,
  rawKey: unknown,
  opts?: WriteOptions,
): Promise<WorkOutcome<Task>> {
  const checked = validateTaskLinkKey(rawKey)
  if (!checked.ok) {
    return { ok: false, reason: "invalid-target", detail: checked.detail, violations: [...checked.violations] }
  }
  const stored = await store.getTask(taskId)
  if (!stored) return { ok: false, reason: "not-found", detail: `Task ${taskId} does not exist.` }
  const existing = stored.value
  const now = clockMs(opts?.now)
  if (!isTerminalStatus(existing.status)) {
    const fence = checkFence(existing, opts, now)
    if (fence) return { ok: false, reason: "fenced", detail: fence }
  }
  const hadKey = (existing.links ?? []).some((link) => link.key === checked.key)
  if (!hadKey) {
    return {
      ok: false,
      reason: "not-found",
      detail: `Task ${taskId} has no external link with key "${checked.key}".`,
    }
  }
  const stamp = nowIso(opts?.now)
  const applied = applyTaskLinksPatch(existing.links, { removeLinkKeys: [checked.key] }, stamp)
  if (!applied.ok) {
    return { ok: false, reason: "invalid-target", detail: applied.detail, violations: [...applied.violations] }
  }
  const next: Task = { ...existing, updatedAt: stamp }
  if (applied.links) next.links = applied.links
  else delete next.links
  return await writeTask(store, next, stored.rev)
}
