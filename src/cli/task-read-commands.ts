import { buildTaskHistory, readTaskHistory } from "../core/task-history.js"
import { openHoldsForTask } from "../core/request-holds.js"
import { diffTaskSince, parseSinceTime } from "../core/task-diff.js"
import { taskPlan } from "../core/context-plans.js"
import { withShortTaskId } from "../core/task-short-id.js"
import {
  classifyTask,
  classifyTasks,
  EFFECTIVE_TASK_STATUSES,
  isEffectiveTaskStatus,
  loadPredecessorClosure,
  type EffectiveTaskStatus,
} from "../core/task-classification.js"
import { validateHandoffToFilter, validateHostFilter } from "../core/task-handoff.js"
import { ALL_TASK_STATUSES, type TaskStatus } from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import { boolFlag, listFlag, strFlag } from "./args.js"
import { readFilterTagsFlag } from "./tag-flags.js"
import { printJsonWithMarks, printWithMarks } from "./context-output.js"
import { renderTaskDiffMarkdown, renderTaskHistoryMarkdown, renderTaskMarkdown } from "./task-render.js"
import type { TaskCommandArgs, TaskCommandDeps } from "./task-subcommands.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { nearestId, notFoundRefusal, unknownValueRefusal, usageRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"
import { AUDIT_PLANS_CHAIN } from "../store/types.js"
import { openTask } from "../core/task-reservation.js"

const TASK_STATUSES: readonly TaskStatus[] = ALL_TASK_STATUSES

/** Refuse a missing task id with the nearest match and the exact command to re-run. */
export async function reportTaskNotFound(
  store: TaskCommandDeps["store"],
  id: string,
  subcommand: "show" | "history" | "edit",
): Promise<number> {
  const ids = store.listTaskIds ? await store.listTaskIds() : (await store.listTasks()).map((doc) => doc.value.id)
  const nearest = nearestId(id, ids)
  const wayOut = nearest === undefined ? undefined : `rattorney task ${subcommand} ${nearest}`
  reportRefusal(notFoundRefusal("task", id, "the tasks of this store", nearest, wayOut), TASK_REFUSED)
  return 1
}

/** Dispatch read-only `rattorney task` subcommands (`list`, `ready`, `show`, `history`). */
export async function runTaskReadSubcommand(
  sub: string,
  args: TaskCommandArgs,
  deps: TaskCommandDeps,
): Promise<number | undefined> {
  const { flags, multi, positional } = args
  const engine = deps.engine

  if (sub === "list") {
    const statuses = listFlag(flags, "status")
    for (const status of statuses) {
      if (!TASK_STATUSES.includes(status as TaskStatus)) {
        reportRefusal(unknownValueRefusal("task status", status, [...TASK_STATUSES]), TASK_REFUSED)
        return 2
      }
    }
    const rawEffective = listFlag(flags, "effective")
    const effectiveStatuses: EffectiveTaskStatus[] = []
    for (const effective of rawEffective) {
      if (!isEffectiveTaskStatus(effective)) {
        reportRefusal(
          unknownValueRefusal("effective task status", effective, [...EFFECTIVE_TASK_STATUSES]),
          TASK_REFUSED,
        )
        return 2
      }
      effectiveStatuses.push(effective)
    }
    const explicitChain = strFlag(flags, "chain")
    const includeAll = boolFlag(flags, "all")
    const filterTags = readFilterTagsFlag(flags, multi)
    const handoffToFilter =
      flags["handoff-to"] !== undefined
        ? validateHandoffToFilter(strFlag(flags, "handoff-to") ?? "")
        : { ok: true as const }
    if (!handoffToFilter.ok) {
      reportRefusal(`REFUSED: ${handoffToFilter.detail}`, TASK_REFUSED)
      return 2
    }
    const hostFilter =
      flags.host !== undefined
        ? validateHostFilter(strFlag(flags, "host") ?? "")
        : { ok: true as const }
    if (!hostFilter.ok) {
      reportRefusal(`REFUSED: ${hostFilter.detail}`, TASK_REFUSED)
      return 2
    }
    const rawTasks = await engine.listTasks({
      ...(strFlag(flags, "project") ? { project: strFlag(flags, "project") } : {}),
      ...(explicitChain ? { chain: explicitChain } : {}),
      ...(!explicitChain && !includeAll ? { excludeChains: [AUDIT_PLANS_CHAIN] } : {}),
      ...(filterTags.length > 0 ? { tags: filterTags } : {}),
      ...(handoffToFilter.value ? { handoffTo: handoffToFilter.value } : {}),
      ...(hostFilter.value ? { host: hostFilter.value } : {}),
      ...(statuses.length === 1 ? { status: statuses[0] as TaskStatus } : {}),
      ...(statuses.length > 1 ? { statuses: statuses as TaskStatus[] } : {}),
    })
    const scoped = explicitChain || includeAll ? rawTasks : rawTasks.filter((t) => t.chain !== AUDIT_PLANS_CHAIN)
    const nowMs = Date.now()
    const sessionId = strFlag(flags, "session")?.trim() || undefined
    const closure = await loadPredecessorClosure(deps.store, scoped)
    const classified = classifyTasks(scoped, closure, nowMs, { sessionId })
    const effectiveSet = effectiveStatuses.length > 0 ? new Set(effectiveStatuses) : undefined
    const tasks = effectiveSet
      ? scoped.filter((task) => effectiveSet.has(classified.get(task.id)!.effectiveStatus))
      : scoped
    printResult(
      JSON.stringify(
        tasks.map((task) => summarizeTask(task, classified.get(task.id), nowMs, engine.assessTaskCapabilities(task))),
        null,
        2,
      ),
    )
    return 0
  }

  if (sub === "ready") {
    const filterTags = readFilterTagsFlag(flags, multi)
    const ignoreRoomPlan = boolFlag(flags, "ignore-room-plan")
    const sessionId = strFlag(flags, "session")?.trim() || undefined
    const hostFilter =
      flags.host !== undefined
        ? validateHostFilter(strFlag(flags, "host") ?? "")
        : { ok: true as const }
    if (!hostFilter.ok) {
      reportRefusal(`REFUSED: ${hostFilter.detail}`, TASK_REFUSED)
      return 2
    }
    const tasks = await engine.listReadyTasks({
      ...(strFlag(flags, "project") ? { project: strFlag(flags, "project") } : {}),
      ...(strFlag(flags, "chain") ? { chain: strFlag(flags, "chain") } : {}),
      ...(filterTags.length > 0 ? { tags: filterTags } : {}),
      ...(hostFilter.value ? { host: hostFilter.value } : {}),
      ...(sessionId ? { sessionId } : {}),
      origin: "cli",
      ...(ignoreRoomPlan ? { ignoreRoomPlan: true } : {}),
    })
    const nowMs = Date.now()
    const closure = await loadPredecessorClosure(deps.store, tasks)
    const classified = classifyTasks(tasks, closure, nowMs, { ignoreRoomPlan, sessionId })
    printResult(
      JSON.stringify(
        tasks.map((task) => summarizeTask(task, classified.get(task.id), nowMs, engine.assessTaskCapabilities(task))),
        null,
        2,
      ),
    )
    return 0
  }

  if (sub === "show") {
    const id = positional[0]
    const diff = boolFlag(flags, "diff")
    const since = strFlag(flags, "since")
    if (!id) {
      reportRefusal(usageRefusal("task show", "rattorney task show <id> [--session <id>] [--md] [--diff --since <time>]"), TASK_REFUSED)
      return 2
    }
    if (diff && !since) {
      reportRefusal("ERROR: --diff needs --since <time>: the diff is measured against a time.", TASK_REFUSED)
      return 2
    }
    if (since && !diff) {
      reportRefusal("ERROR: --since <time> needs --diff: the time is the measure of the diff.", TASK_REFUSED)
      return 2
    }
    if (since && parseSinceTime(since) === undefined) {
      reportRefusal(`ERROR: --since needs a time that can be read, but "${since}" is not one.`, TASK_REFUSED)
      return 2
    }
    // Only a named session reserves the task: a person who looks at it does not hold it back.
    const opened = await openTask(deps.store, id, strFlag(flags, "session")?.trim() || undefined, new Date(), "cli")
    if (!opened) return reportTaskNotFound(deps.store, id, "show")
    const { task, classification } = opened
    const claimHint = opened.claimHint ? { claimHint: opened.claimHint } : {}
    const hintLines = opened.claimHint ? `${opened.claimHint}\n\n` : ""
    const history = buildTaskHistory(task)
    if (diff) {
      const taskDiff = diffTaskSince(history, since ?? "")
      if (boolFlag(flags, "md")) {
        printWithMarks(taskPlan(task), `${hintLines}${renderTaskDiffMarkdown(taskDiff)}`)
        return 0
      }
      printJsonWithMarks(taskPlan(task), { ...claimHint, ...withShortTaskId(taskDiff) })
      return 0
    }
    const openHolds = await openHoldsForTask(deps.store, task)
    const assessment = engine.assessTaskCapabilities(task)
    if (boolFlag(flags, "md")) {
      printWithMarks(
        taskPlan(task),
        `${hintLines}${renderTaskMarkdown(task, history.current.at, classification, openHolds, assessment)}`,
      )
      return 0
    }
    printJsonWithMarks(taskPlan(task), {
      ...claimHint,
      ...withShortTaskId(task),
      ...(openHolds.length > 0 ? { openHolds } : {}),
      ...(!assessment.available
        ? {
            missingRequiredCapabilities: assessment.missing,
            ...(assessment.reassignmentHint ? { reassignmentHint: assessment.reassignmentHint } : {}),
          }
        : {}),
      effectiveStatus: classification.effectiveStatus,
      holdReasons: [...classification.holdReasons],
      isReady: classification.isReady,
      currentSince: history.current.at,
    })
    return 0
  }

  if (sub === "history") {
    const id = positional[0]
    if (!id) {
      reportRefusal(usageRefusal("task history", "rattorney task history <id> [--md]"), TASK_REFUSED)
      return 2
    }
    const history = await readTaskHistory(deps.store, id)
    if (!history) return reportTaskNotFound(deps.store, id, "history")
    if (boolFlag(flags, "md")) {
      printResult(renderTaskHistoryMarkdown(history))
      return 0
    }
    printResult(JSON.stringify(history, null, 2))
    return 0
  }

  return undefined
}
