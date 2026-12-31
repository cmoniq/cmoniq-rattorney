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
import { readCliHandoffFlags } from "../adapters/task-handoff-argument.js"
import { readCliWakeUpFlags } from "../adapters/task-wakeup-argument.js"
import { taskPlan } from "../core/context-plans.js"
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
import { boolFlag, listFlag, strFlag } from "./args.js"
import { readCreateTagsFlag } from "./tag-flags.js"
import { printJsonWithMarks } from "./context-output.js"
import { readBatchFlags, reportBatchWarning } from "./task-batch.js"
import { runMaintenanceCommand } from "./task-maintenance.js"
import { runTaskPlan } from "./task-plan.js"
import { reportTaskNotFound, runTaskReadSubcommand } from "./task-read-commands.js"
import { renderTaskExport } from "./task-render.js"
import { readOptionalBody, runTaskUpdate } from "./task-update.js"
import { runTaskHandoff } from "./task-handoff.js"
import { runTaskLink } from "./task-link.js"
import { runTaskSnooze } from "./task-snooze.js"
import { readTaskFocusFlag, runTaskFocusStep } from "./task-focus-step.js"
import { runTaskRenameCheck, runTaskVerify } from "./task-verification.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { printResult, reportRefusal, reportWarning } from "../logging/output.js"
import { failedRefusal, unknownValueRefusal, usageRefusal, warningMessage } from "../logging/refusal-message.js"
import { TASK_REFUSED, TASK_WARNED } from "../logging/events.js"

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

/** The subcommand of the task group, inside the context of the task it works on. */
export async function runTaskSubcommand(
  sub: string | undefined,
  args: TaskCommandArgs,
  deps: TaskCommandDeps,
): Promise<number> {
  const { flags, multi, positional } = args
  const engine = deps.engine
  if (!sub) {
    reportRefusal(usageRefusal("task", "rattorney task <create|list|maintenance|ready|show|history|supersede-attempt|delivery|confirm-delivery|record-merge|claim|renew|release|handoff|update|snooze|focus-step|plan|verify|rename-check|note|link|edit|close|export> [options]"), TASK_REFUSED)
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
      reportRefusal(usageRefusal("task create", "rattorney task create --project <id> --title \"<title>\" [--chain <name>] [--blocked-by <id1,id2>] [--conflicts-with <id1,id2>] [--verify \"<check>\"]"), TASK_REFUSED)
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
    const handoffFlag = readCliHandoffFlags(flags)
    if (handoffFlag.provided && !handoffFlag.ok) {
      if (handoffFlag.violations?.length) reportInputRefusals(handoffFlag.violations)
      reportRefusal(handoffFlag.error, TASK_REFUSED)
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
      conflictsWith: listFlag(flags, "conflicts-with"),
      verification: checks,
      ...(requirements.length > 0 ? { requirements } : {}),
      ...(batch !== undefined ? { batch } : {}),
      ...(taskFocusFlag.provided && taskFocusFlag.ok ? { taskFocus: taskFocusFlag.steps } : {}),
      ...(wakeUpFlag.provided && wakeUpFlag.ok ? { wakeUp: { ok: true, value: wakeUpFlag.value } } : {}),
      ...(handoffFlag.provided && handoffFlag.ok ? { handoff: { ok: true, value: handoffFlag.value } } : {}),
    }, { ...requirementOptionsOf(), ...(resolvedSession ? { session: resolvedSession } : {}) })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal("creating the task", res.detail ?? "The store did not accept the task."), TASK_REFUSED)
      return 1
    }
    if (res.warning) {
      const subject = res.warning.includes("focus-step") ? "the task focus" : "the conflicting tasks"
      reportWarning(warningMessage(subject, res.warning), TASK_WARNED)
    }
    printJsonWithMarks(taskPlan(res.value), summarizeTask(res.value))
    return 0
  }

  if (sub === "maintenance") {
    return await runMaintenanceCommand(flags, { engine, store: deps.store })
  }

  const readResult = await runTaskReadSubcommand(sub, args, deps)
  if (readResult !== undefined) return readResult

  const delivered = await runDeliverySubcommand(sub, deps.store, engine, positional[0], flags, session)
  if (delivered !== undefined) return delivered

  const leased = await runLeaseSubcommand(sub, engine, deps.store, positional[0], flags, resolvedSession, sessionInstruction)
  if (leased !== undefined) return leased

  if (sub === "handoff") return await runTaskHandoff(positional[0], flags, { engine, store: deps.store, resolvedSession })
  if (sub === "update") return await runTaskUpdate(positional[0], flags, { engine, store: deps.store, session, multi })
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

  if (sub === "link") {
    return await runTaskLink(positional[0], positional[1], flags, { engine, session })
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
      // connection: outside — the editor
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
    printResult(
      JSON.stringify(
        {
          ...summarizeTask(res.value),
          ...(res.concludedStaleRequests?.length ? { concludedStaleRequests: res.concludedStaleRequests } : {}),
          ...(res.openLinkedRequests?.length ? { openLinkedRequests: res.openLinkedRequests } : {}),
        },
        null,
        2,
      ),
    )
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
