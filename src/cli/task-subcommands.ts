import { resolveCommandSession } from "@cmoniq/cmoniq-ide-adapter"
import { runDeliverySubcommand } from "./task-delivery.js"
import { runLeaseSubcommand } from "./task-lease-commands.js"
import { readWorktreeSession } from "../worktree/worktree-session.js"
import { evaluateCloseTaskCheckIn } from "../lifecycle/telemetry.js"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { applyTaskCreateArguments, requirementOptionsOf } from "../adapters/task-create-argument.js"
import { readCliWakeUpFlags } from "../adapters/task-wakeup-argument.js"
import { buildTaskHistory, readTaskHistory } from "../core/task-history.js"
import { diffTaskSince, parseSinceTime } from "../core/task-diff.js"
import { taskPlan } from "../core/context-plans.js"
import { withShortTaskId } from "../core/task-short-id.js"
import type { WorkEngine } from "../core/work-engine.js"
import {
  ALL_TASK_STATUSES,
  TASK_RESOLUTIONS,
  UNFINISHED_STATUSES,
  type TaskNoteKind,
  type TaskResolution,
  type TaskStatus,
} from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import type { Store } from "../store/types.js"
import { boolFlag, listFlag, readStdin, strFlag } from "./args.js"
import { readCreateTagsFlag, readFilterTagsFlag } from "./tag-flags.js"
import { printJsonWithMarks, printWithMarks } from "./context-output.js"
import { readBatchFlags, reportBatchWarning } from "./task-batch.js"
import { runMaintenanceCommand } from "./task-maintenance.js"
import { runTaskPlan } from "./task-plan.js"
import { renderTaskDiffMarkdown, renderTaskExport, renderTaskHistoryMarkdown, renderTaskMarkdown } from "./task-render.js"
import { readOptionalBody, runTaskUpdate } from "./task-update.js"
import { runTaskSnooze } from "./task-snooze.js"
import { readTaskFocusFlag, runTaskFocusStep } from "./task-focus-step.js"
import { runTaskRenameCheck, runTaskVerify } from "./task-verification.js"
import { printResult, reportRefusal, causeOf } from "../logging/output.js"
import { usageRefusal, unknownValueRefusal, notFoundRefusal, failedRefusal, nearestId } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"

export interface TaskCommandDeps {
  engine: WorkEngine
  /** The store the tasks live in - the history of a task is read from it. */
  store: Store
  /** Optional session from the caller/environment; omitted when unresolved so `resolveCommandSession` decides. */
  session?: string
}

/** The arguments of the task group, parsed once for every subcommand. */
export interface TaskCommandArgs {
  flags: Record<string, string | boolean>
  multi: Record<string, string[]>
  positional: string[]
}

const TASK_STATUSES: readonly TaskStatus[] = ALL_TASK_STATUSES
const NOTE_KINDS: TaskNoteKind[] = ["handoff", "problem", "info", "decision"]
/** Machine-generated chain omitted from default `task list` unless requested via `--chain` or `--all`. */
const AUDIT_PLANS_CHAIN = "audit-plans"

/** Refuse a missing task id with the nearest match and the exact command to re-run. */
async function reportTaskNotFound(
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

/** The subcommand of the task group, inside the context of the task it works on. */
export async function runTaskSubcommand(
  sub: string | undefined,
  args: TaskCommandArgs,
  deps: TaskCommandDeps,
): Promise<number> {
  const { flags, multi, positional } = args
  const engine = deps.engine
  if (!sub) {
    reportRefusal(usageRefusal("task", "rattorney task <create|list|maintenance|ready|show|history|supersede-attempt|delivery|confirm-delivery|record-merge|claim|renew|release|update|snooze|focus-step|plan|verify|rename-check|note|edit|close|export> [options]"), TASK_REFUSED)
    return 2
  }
  const explicitSession = strFlag(flags, "session") || deps.session
  const commandHint = `rattorney task ${sub} ${positional[0] ?? "<id>"} --session <session-id>`
  const sessionResolution = resolveCommandSession({
    ...(explicitSession ? { explicitSession } : {}),
    cwd: process.cwd(),
    commandHint,
  })
  const worktreeSession = !explicitSession ? readWorktreeSession(process.cwd()) : ""
  const resolvedSession =
    explicitSession ||
    (sessionResolution.ok && sessionResolution.source === "env" ? sessionResolution.sessionId : "") ||
    worktreeSession ||
    (sessionResolution.ok ? sessionResolution.sessionId : "") ||
    undefined
  const sessionInstruction = sessionResolution.ok ? undefined : sessionResolution.instruction
  const session = resolvedSession ?? "cli"

  if (sub === "create") {
    const project = strFlag(flags, "project")
    const title = strFlag(flags, "title")
    if (!project || !title) {
      reportRefusal(usageRefusal("task create", "rattorney task create --project <id> --title \"<title>\" [--chain <name>] [--blocked-by <id1,id2>] [--verify \"<check>\"]"), TASK_REFUSED)
      return 2
    }
    const checks = multi.verify ?? []
    const batch = await readBatchFlags(flags, { project })
    if (batch !== undefined) {
      if (batch.warning) reportBatchWarning(batch.warning)
      if (!batch.ok) {
        reportRefusal(failedRefusal("reading the batch marking", batch.detail), TASK_REFUSED)
        return 2
      }
    }
    const taskFocusFlag = readTaskFocusFlag(flags)
    if (taskFocusFlag.provided && !taskFocusFlag.ok) {
      reportRefusal(taskFocusFlag.error, TASK_REFUSED)
      return 2
    }
    const wakeUpFlag = readCliWakeUpFlags(flags)
    if (wakeUpFlag.provided && !wakeUpFlag.ok) {
      reportRefusal(wakeUpFlag.error, TASK_REFUSED)
      return 2
    }
    const initialStatus = strFlag(flags, "status")
    if (initialStatus !== undefined && !UNFINISHED_STATUSES.includes(initialStatus as TaskStatus)) {
      reportRefusal(unknownValueRefusal("task status", initialStatus, [...UNFINISHED_STATUSES]), TASK_REFUSED)
      return 2
    }
    const tagsFlag = readCreateTagsFlag(flags, multi, "task create")
    if (!tagsFlag.ok) {
      reportRefusal(tagsFlag.error, TASK_REFUSED)
      return 2
    }
    const requirements = listFlag(flags, "requirements")
    const res = await applyTaskCreateArguments(engine, {
      project,
      title,
      body: readOptionalBody(flags) ?? "",
      ...(initialStatus !== undefined ? { status: initialStatus as TaskStatus } : {}),
      ...(strFlag(flags, "chain") ? { chain: strFlag(flags, "chain") } : {}),
      ...(tagsFlag.provided ? { tags: tagsFlag.tags } : {}),
      blockedBy: listFlag(flags, "blocked-by"),
      verification: checks,
      ...(requirements.length > 0 ? { requirements } : {}),
      ...(batch !== undefined ? { batch } : {}),
      ...(taskFocusFlag.provided && taskFocusFlag.ok ? { taskFocus: taskFocusFlag.steps } : {}),
      ...(wakeUpFlag.provided && wakeUpFlag.ok ? { wakeUp: { ok: true, value: wakeUpFlag.value } } : {}),
    }, requirementOptionsOf())
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal("creating the task", res.detail ?? "The store did not accept the task."), TASK_REFUSED)
      return 1
    }
    printJsonWithMarks(taskPlan(res.value), summarizeTask(res.value))
    return 0
  }

  if (sub === "maintenance") {
    return await runMaintenanceCommand(flags, { engine, store: deps.store })
  }

  if (sub === "list") {
    const statuses = listFlag(flags, "status")
    for (const status of statuses) {
      if (!TASK_STATUSES.includes(status as TaskStatus)) {
        reportRefusal(unknownValueRefusal("task status", status, [...TASK_STATUSES]), TASK_REFUSED)
        return 2
      }
    }
    const explicitChain = strFlag(flags, "chain")
    const includeAll = boolFlag(flags, "all")
    const filterTags = readFilterTagsFlag(flags, multi)
    const rawTasks = await engine.listTasks({
      ...(strFlag(flags, "project") ? { project: strFlag(flags, "project") } : {}),
      ...(explicitChain ? { chain: explicitChain } : {}),
      ...(filterTags.length > 0 ? { tags: filterTags } : {}),
      ...(statuses.length === 1 ? { status: statuses[0] as TaskStatus } : {}),
      ...(statuses.length > 1 ? { statuses: statuses as TaskStatus[] } : {}),
    })
    const tasks = explicitChain || includeAll ? rawTasks : rawTasks.filter((t) => t.chain !== AUDIT_PLANS_CHAIN)
    printResult(JSON.stringify(tasks.map(summarizeTask), null, 2))
    return 0
  }

  if (sub === "ready") {
    const filterTags = readFilterTagsFlag(flags, multi)
    const tasks = await engine.listReadyTasks({
      ...(strFlag(flags, "project") ? { project: strFlag(flags, "project") } : {}),
      ...(strFlag(flags, "chain") ? { chain: strFlag(flags, "chain") } : {}),
      ...(filterTags.length > 0 ? { tags: filterTags } : {}),
      ...(boolFlag(flags, "ignore-room-plan") ? { ignoreRoomPlan: true } : {}),
    })
    printResult(JSON.stringify(tasks.map(summarizeTask), null, 2))
    return 0
  }

  if (sub === "show") {
    const id = positional[0]
    const diff = boolFlag(flags, "diff")
    const since = strFlag(flags, "since")
    if (!id) {
      reportRefusal(usageRefusal("task show", "rattorney task show <id> [--md] [--diff --since <time>]"), TASK_REFUSED)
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
    const task = await engine.getTask(id)
    if (!task) return reportTaskNotFound(deps.store, id, "show")
    const history = buildTaskHistory(task)
    if (diff) {
      const taskDiff = diffTaskSince(history, since ?? "")
      if (boolFlag(flags, "md")) {
        printWithMarks(taskPlan(task), renderTaskDiffMarkdown(taskDiff))
        return 0
      }
      printJsonWithMarks(taskPlan(task), withShortTaskId(taskDiff))
      return 0
    }
    if (boolFlag(flags, "md")) {
      printWithMarks(taskPlan(task), renderTaskMarkdown(task, history.current.at))
      return 0
    }
    printJsonWithMarks(taskPlan(task), { ...withShortTaskId(task), currentSince: history.current.at })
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

  const delivered = await runDeliverySubcommand(sub, deps.store, engine, positional[0], flags, session)
  if (delivered !== undefined) return delivered

  const leased = await runLeaseSubcommand(sub, engine, positional[0], flags, resolvedSession, sessionInstruction)
  if (leased !== undefined) return leased

  if (sub === "update") return await runTaskUpdate(positional[0], flags, { engine, session, multi })
  if (sub === "snooze") return await runTaskSnooze(positional[0], flags, { engine, session })
  if (sub === "plan") return await runTaskPlan(positional[0], flags, { engine, store: deps.store, session })
  if (sub === "verify") return await runTaskVerify(positional[0], flags, { engine, session })
  if (sub === "rename-check") return await runTaskRenameCheck(positional[0], flags, { engine, session })
  if (sub === "focus-step") return await runTaskFocusStep(positional[0], flags, { engine, session })

  if (sub === "note") {
    const id = positional[0]
    const text = strFlag(flags, "text")
    if (!id || !text) {
      reportRefusal(usageRefusal("task note", "rattorney task note <id> --text \"<md>\" [--kind handoff|problem|info|decision] [--approval-id <id> --content-hash <sha256>]"), TASK_REFUSED)
      return 2
    }
    const kind = strFlag(flags, "kind") as TaskNoteKind | undefined
    if (kind !== undefined && !NOTE_KINDS.includes(kind)) {
      reportRefusal(unknownValueRefusal("note kind", kind, NOTE_KINDS), TASK_REFUSED)
      return 2
    }
    const approvalId = strFlag(flags, "approval-id")
    const contentHash = strFlag(flags, "content-hash")
    const res = await engine.addTaskNote({
      taskId: id, text,
      ...(kind !== undefined ? { kind } : {}),
      ...(approvalId !== undefined ? { approvalId } : {}),
      ...(contentHash !== undefined ? { contentHash } : {}),
    })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`adding the note to the task ${id}`, res.detail ?? "The store did not accept the note."), TASK_REFUSED)
      return 1
    }
    printResult(JSON.stringify(summarizeTask(res.value), null, 2))
    return 0
  }

  if (sub === "edit") {
    const id = positional[0]
    if (!id) {
      reportRefusal(usageRefusal("task edit", "rattorney task edit <id>"), TASK_REFUSED)
      return 2
    }
    const task = await engine.getTask(id)
    if (!task) return reportTaskNotFound(deps.store, id, "edit")
    const editor = process.env.EDITOR?.trim() || "vi"
    const dir = mkdtempSync(join(tmpdir(), "rattorney-task-"))
    const file = join(dir, `${id.replace(/[^a-zA-Z0-9._-]/g, "_")}.md`)
    try {
      writeFileSync(file, task.body, "utf8")
      // The editor may carry arguments of its own (`code --wait`), so it runs through a shell.
      execFileSync(editor, [file], { stdio: "inherit", shell: true })
      const edited = readFileSync(file, "utf8")
      if (edited === task.body) {
        printResult(`Task ${id} is unchanged - the body stays as it is.`)
        return 0
      }
      const res = await engine.updateTask(id, { body: edited }, { sessionId: session })
      if (!res.ok || !res.value) {
        reportRefusal(failedRefusal(`writing the body of the task ${id}`, res.detail ?? "The store did not accept the body."), TASK_REFUSED)
        return 1
      }
      printJsonWithMarks(taskPlan(res.value), summarizeTask(res.value))
      return 0
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }

  if (sub === "close") {
    const id = positional[0]
    if (!id) {
      reportRefusal(usageRefusal("task close", `rattorney task close <id> [--resolution ${TASK_RESOLUTIONS.join("|")}] [--force]`), TASK_REFUSED)
      return 2
    }
    const resolution = (strFlag(flags, "resolution") ?? "completed") as TaskResolution
    if (!TASK_RESOLUTIONS.includes(resolution)) {
      reportRefusal(unknownValueRefusal("resolution", resolution, [...TASK_RESOLUTIONS]), TASK_REFUSED)
      return 2
    }
    const res = await engine.closeTask({
      taskId: id,
      resolution,
      sessionId: session,
      force: boolFlag(flags, "force"),
    })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`closing the task ${id}`, res.detail ?? "The store did not close the task."), TASK_REFUSED)
      if (res.blocking && res.blocking.length > 0) {
        reportRefusal(
          `REFUSED: the task ${id} cannot be closed - checks are open.\n` + `Open checks: ${res.blocking.map((item) => `#${item.index} ${item.check} (${item.status})`).join(", ")}.\n` +
          `Record each check that you ran: rattorney task verify ${id} --index <n> --status passed`, TASK_REFUSED)
      }
      return 1
    }
    printResult(JSON.stringify(summarizeTask(res.value), null, 2))
    const advisory = evaluateCloseTaskCheckIn({ resolution, sessionId: session })
    if (advisory !== null) {
      process.stderr.write(`${advisory}\n`)
    }
    return 0
  }

  if (sub === "export") {
    const statuses = listFlag(flags, "status")
    for (const status of statuses) {
      if (!TASK_STATUSES.includes(status as TaskStatus)) {
        reportRefusal(unknownValueRefusal("task status", status, [...TASK_STATUSES]), TASK_REFUSED)
        return 2
      }
    }
    const dir = strFlag(flags, "dir") || join(process.cwd(), "rattorney-tasks-export")
    mkdirSync(dir, { recursive: true })
    const tasks = await engine.listTasks()
    const filtered = statuses.length ? tasks.filter((task) => statuses.includes(task.status)) : tasks
    for (const task of filtered) {
      const file = join(dir, `${task.id.replace(/^task:/, "").replace(/[^a-zA-Z0-9._-]/g, "_")}.md`)
      writeFileSync(file, renderTaskExport(task), "utf8")
    }
    printResult(`Exported ${filtered.length} task(s) to ${dir}.`)
    return 0
  }

  return 2
}
