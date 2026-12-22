import { createHash } from "node:crypto"
import type { Store } from "../store/types.js"
import type { Task } from "./work-model.js"

/**
 * The short id of a task: `t-` and the first six hexadecimal characters of the SHA-256 of
 * the full task id.
 *
 * The id is derived, never stored: every task has one, the old ones included, and two
 * sessions that work offline cannot hand out the same one. A command that names a task
 * accepts the short id and any longer prefix of the same hash, the way git accepts a
 * prefix of a commit id - a prefix that names more than one task is refused.
 */

/** The number of hexadecimal characters of the short id that rattorney shows. */
export const SHORT_TASK_ID_LENGTH = 6

/** The form of a task id that names a task by a prefix of its hash. */
const SHORT_TASK_ID_PATTERN = /^t-[0-9a-f]{1,64}$/

/** The hash of a task id - the whole digest, because a longer prefix may be named. */
export function shortTaskHash(taskId: string): string {
  return createHash("sha256").update(taskId, "utf8").digest("hex")
}

/** The short id of a task: `t-` and the first six characters of its hash. */
export function deriveShortTaskId(taskId: string): string {
  return `t-${shortTaskHash(taskId).slice(0, SHORT_TASK_ID_LENGTH)}`
}

/** The record of a task with its short id - what a command shows for one task. */
export function withShortTaskId<T extends { id: string }>(task: T): T & { shortId: string } {
  return { ...task, shortId: deriveShortTaskId(task.id) }
}

/** Whether a value names a task by a prefix of its hash. */
export function isShortTaskId(value: string): boolean {
  return SHORT_TASK_ID_PATTERN.test(value.trim())
}

/** Raised when a short id names no task or more than one. */
export class ShortTaskIdError extends Error {
  constructor(message: string) {
    super(message)
    this.name = "ShortTaskIdError"
  }
}

/** The outcome of resolving a short id: the task it names, or the refusal. */
export interface ShortTaskIdResolution {
  ok: boolean
  /** The full id of the task, when the short id named exactly one. */
  id?: string
  /** The refusal, when the short id named none or more than one task. */
  message?: string
}

/** How many characters two hexadecimal strings share at their head. */
function commonPrefixLength(left: string, right: string): number {
  let length = 0
  while (length < left.length && length < right.length && left[length] === right[length]) length += 1
  return length
}

/** How many characters of two hexadecimal strings differ. */
function hammingDistance(left: string, right: string): number {
  const length = Math.max(left.length, right.length)
  let distance = 0
  for (let index = 0; index < length; index += 1) {
    if (left[index] !== right[index]) distance += 1
  }
  return distance
}

/**
 * The shortest prefix that tells the tasks apart.
 *
 * The refusal of an ambiguous short id has to name a way out: a prefix that reaches into
 * the hash far enough to be unique. A hash collision leaves no such prefix, and the
 * refusal says so instead of naming one that does not resolve.
 */
function resolvingPrefix(tasks: Task[], hex: string): string | undefined {
  for (let length = hex.length + 1; length <= 64; length += 1) {
    const prefixes = new Set(tasks.map((task) => shortTaskHash(task.id).slice(0, length)))
    if (prefixes.size === tasks.length) return `t-${shortTaskHash(tasks[0].id).slice(0, length)}`
  }
  return undefined
}

/** The refusal of a short id that names more than one task. */
function describeAmbiguity(value: string, tasks: Task[]): string {
  const lines = [`The short id ${value} names ${tasks.length} tasks:`]
  for (const task of tasks) lines.push(`  ${task.id}: ${task.title}`)
  const wayOut = resolvingPrefix(tasks, value.trim().slice(2))
  lines.push(
    wayOut
      ? `A longer prefix of the short id names one of them: ${wayOut}.`
      : "No prefix of the hash tells them apart - name the full task id.",
  )
  return lines.join("\n")
}

/**
 * The refusal of a short id that names no task.
 *
 * The nearest task is named, because a short id that is wrong is nearly always a short
 * id that was copied wrong: the closest one is the one the reader meant.
 */
function describeUnknown(value: string, tasks: Task[]): string {
  const hex = value.trim().slice(2)
  let best: { task: Task; score: number; distance: number } | undefined
  for (const task of tasks) {
    const hash = shortTaskHash(task.id)
    const score = commonPrefixLength(hex, hash)
    const distance = hammingDistance(hex, hash)
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      best = { task, score, distance }
    }
  }
  const lines = [`No task has the short id ${value}.`]
  if (best) {
    lines.push(
      `The nearest is ${deriveShortTaskId(best.task.id)} (${best.task.id}): ${best.task.title}.`,
    )
  }
  return lines.join("\n")
}

/**
 * Resolve a short id to the task it names.
 *
 * A prefix that names one task resolves to it. A prefix that names several is refused by
 * name, and a prefix that names none is refused with the nearest task.
 */
export function resolveShortTaskId(tasks: Task[], value: string): ShortTaskIdResolution {
  const hex = value.trim().slice(2)
  const matches = tasks.filter((task) => shortTaskHash(task.id).startsWith(hex))
  if (matches.length === 1) return { ok: true, id: matches[0].id }
  if (matches.length > 1) return { ok: false, message: describeAmbiguity(value, matches) }
  return { ok: false, message: describeUnknown(value, tasks) }
}

/** Nearest task id to a missing short id, judged purely from the hash of each id. */
function nearestTaskId(ids: readonly string[], hex: string): string | undefined {
  let best: { id: string; score: number; distance: number } | undefined
  for (const id of ids) {
    const hash = shortTaskHash(id)
    const score = commonPrefixLength(hex, hash)
    const distance = hammingDistance(hex, hash)
    if (!best || score > best.score || (score === best.score && distance < best.distance)) {
      best = { id, score, distance }
    }
  }
  return best?.id
}

/**
 * Resolve the task ids of a command: a full id passes through, a short id names its task.
 *
 * Uses key-only `listTaskIds()` when the store provides it so happy-path lookups never load
 * full task documents; on ambiguity or unknown ids, loads only the matching/nearest tasks
 * to report titles.
 */
export async function resolveTaskIds(store: Store, values: readonly string[]): Promise<string[]> {
  const wanted = values.map((value) => value.trim())
  if (!wanted.some(isShortTaskId)) return [...wanted]
  if (store.listTaskIds) {
    const ids = await store.listTaskIds()
    const resolved: string[] = []
    for (const value of wanted) {
      if (!isShortTaskId(value)) {
        resolved.push(value)
        continue
      }
      const hex = value.slice(2)
      const matches = ids.filter((id) => shortTaskHash(id).startsWith(hex))
      if (matches.length === 1) {
        resolved.push(matches[0])
        continue
      }
      if (matches.length > 1) {
        const docs = (await store.listTasks({ ids: matches })).map((doc) => doc.value)
        throw new ShortTaskIdError(describeAmbiguity(value, docs))
      }
      const nearestId = nearestTaskId(ids, hex)
      const nearestDoc = nearestId ? (await store.getTask(nearestId))?.value : undefined
      throw new ShortTaskIdError(describeUnknown(value, nearestDoc ? [nearestDoc] : []))
    }
    return resolved
  }
  const docs = await store.listTasks()
  const tasks = docs.map((doc) => doc.value)
  return wanted.map((value) => {
    if (!isShortTaskId(value)) return value
    const resolution = resolveShortTaskId(tasks, value)
    if (resolution.ok && resolution.id) return resolution.id
    throw new ShortTaskIdError(resolution.message ?? `No task has the short id ${value}.`)
  })
}

/** Resolve one task id of a command - a full id passes through, a short id names its task. */
export async function resolveTaskId(store: Store, value: string): Promise<string> {
  const resolved = await resolveTaskIds(store, [value])
  return resolved[0] ?? value
}
