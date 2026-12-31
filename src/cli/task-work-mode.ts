import type { FeaturesConfig } from "../charter/features.js"
import { loadConfig } from "../charter/config.js"
import { RequestContractEngine } from "../core/engine.js"
import { taskPlan } from "../core/context-plans.js"
import { NON_DECISION_NOTE_KINDS } from "../core/task-notes.js"
import { WorkEngine } from "../core/work-engine.js"
import type { VerificationStatus } from "../core/work-model.js"
import { runRattorneyMcpServer } from "../adapters/mcp-server.js"
import {
  createWorkHttpClient,
  resolveGitHeadSha,
  resolveWorkTokenConfig,
  summarizeWorkTask,
  superviseTaskToTask,
  type WorkHttpClient,
} from "../adapters/work-http-client.js"
import { MemoryStore } from "../store/memory.js"
import { CLI_REFUSED, MCP_WARNED, TASK_REFUSED } from "../logging/events.js"
import { causeOf, printResult, reportRefusal, reportWarning } from "../logging/output.js"
import { failedRefusal, refusalMessage, unknownValueRefusal, usageRefusal } from "../logging/refusal-message.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"
import { printJsonWithMarks, printWithMarks } from "./context-output.js"
import { refuseDisabledFeature } from "./feature-refusal.js"
import { renderTaskMarkdown } from "./task-render.js"

/**
 * Single-task `work` token CLI handlers (`SRQ-RAT-203`).
 *
 * When `RATTORNEY_WORK_TOKEN` is set, `rattorney task` dispatches only `show`, `verify`,
 * `focus-step`, and `note` directly against `/work/tasks/:id/*`, failing closed on every other
 * subcommand without opening a local store or hitting `/store/*`.
 */

const VERIFICATION_STATUSES: readonly VerificationStatus[] = ["pending", "passed", "failed", "skipped"]

function failWorkCall(action: string, err: unknown): number {
  const detail = err instanceof Error ? err.message : String(err)
  reportRefusal(failedRefusal(action, detail), TASK_REFUSED, causeOf(err))
  return 1
}

/** Run `rattorney task <sub>` in single-task `work`-token mode. */
export async function runWorkTaskCommand(
  sub: string | undefined,
  argv: string[],
  workClient: WorkHttpClient,
  cwd: string = process.cwd(),
): Promise<number> {
  if (!sub) {
    reportRefusal(
      usageRefusal("task", "rattorney task <show|verify|focus-step|note> [options] (RATTORNEY_WORK_TOKEN mode)"),
      TASK_REFUSED,
    )
    return 2
  }

  const { flags, positional } = parseArgs(splitJsonFlag(argv).argv)
  const id = positional[0]?.trim()

  if (sub === "show") {
    if (!id) {
      reportRefusal(usageRefusal("task show", "rattorney task show <id> [--md]"), TASK_REFUSED)
      return 2
    }
    if (boolFlag(flags, "diff") || strFlag(flags, "since") !== undefined) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: `rattorney task show --diff` is not available under RATTORNEY_WORK_TOKEN.",
          cause: "The single-task /work/tasks/:id endpoint serves the current bound task without version diff history.",
          wayOut: `Run: rattorney task show ${id}`,
        }),
        TASK_REFUSED,
      )
      return 1
    }
    try {
      const task = await workClient.getTask(id)
      if (boolFlag(flags, "md")) {
        printWithMarks(taskPlan(task), renderTaskMarkdown(superviseTaskToTask(task)))
      } else {
        printJsonWithMarks(taskPlan(task), task)
      }
      return 0
    } catch (err) {
      return failWorkCall(`reading task ${id}`, err)
    }
  }

  if (sub === "verify") {
    const status = strFlag(flags, "status") as VerificationStatus | undefined
    if (!id || !status || !VERIFICATION_STATUSES.includes(status)) {
      reportRefusal(
        usageRefusal(
          "task verify",
          'rattorney task verify <id> (--index <1-based> | --check "<exact>") --status passed|failed|skipped|pending [--comment "..."] [--revision <sha>]',
        ),
        TASK_REFUSED,
      )
      return 2
    }
    const indexRaw = strFlag(flags, "index")
    const check = strFlag(flags, "check")
    if ((indexRaw === undefined) === (check === undefined)) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: rattorney task verify needs one verification item.",
          cause: "Name the verification item by --index or by --check, not by both and not by neither.",
        }),
        TASK_REFUSED,
      )
      return 2
    }
    let index: number | undefined
    if (indexRaw !== undefined) {
      const parsed = Number(indexRaw)
      if (!Number.isInteger(parsed)) {
        reportRefusal(
          refusalMessage({
            verdict: "REFUSED: rattorney task verify needs a 1-based index.",
            cause: `--index must be a 1-based integer, but "${indexRaw}" is not one.`,
          }),
          TASK_REFUSED,
        )
        return 2
      }
      index = parsed
    }
    const comment = strFlag(flags, "comment")
    const explicitRevision = strFlag(flags, "revision")
    const revision = explicitRevision ?? (status === "passed" ? resolveGitHeadSha(cwd) : undefined)
    try {
      const updated = await workClient.updateVerification(id, {
        ...(index !== undefined ? { index } : {}),
        ...(check !== undefined ? { check } : {}),
        status,
        ...(comment !== undefined ? { comment } : {}),
        ...(revision !== undefined ? { revision } : {}),
      })
      printResult(JSON.stringify(summarizeWorkTask(updated), null, 2))
      return 0
    } catch (err) {
      return failWorkCall(`updating the verification item of the task ${id}`, err)
    }
  }

  if (sub === "focus-step") {
    const action = strFlag(flags, "action")
    if (!id || (action !== "conclude" && action !== "skip")) {
      reportRefusal(
        usageRefusal(
          "task focus-step",
          'rattorney task focus-step <id> --action conclude|skip [--step <1-based>] [--evidence "<text>"] [--reason "<text>"]',
        ),
        TASK_REFUSED,
      )
      return 2
    }
    const stepRaw = strFlag(flags, "step")
    let step: number | undefined
    if (stepRaw !== undefined) {
      const parsed = Number(stepRaw)
      if (!Number.isInteger(parsed)) {
        reportRefusal(
          refusalMessage({
            verdict: "REFUSED: rattorney task focus-step needs a 1-based step number.",
            cause: `--step must be a 1-based integer, but "${stepRaw}" is not one.`,
          }),
          TASK_REFUSED,
        )
        return 2
      }
      step = parsed
    }
    const evidence = strFlag(flags, "evidence")
    const reason = strFlag(flags, "reason")
    try {
      const updated = await workClient.updateFocusStep(id, {
        action,
        ...(step !== undefined ? { step } : {}),
        ...(evidence !== undefined ? { evidence } : {}),
        ...(reason !== undefined ? { reason } : {}),
      })
      printResult(JSON.stringify(summarizeWorkTask(updated), null, 2))
      return 0
    } catch (err) {
      return failWorkCall(`updating the focus step of the task ${id}`, err)
    }
  }

  if (sub === "note") {
    const text = strFlag(flags, "text")
    if (!id || !text) {
      reportRefusal(
        usageRefusal("task note", 'rattorney task note <id> --text "<md>" [--kind handoff|problem|info]'),
        TASK_REFUSED,
      )
      return 2
    }
    const kind = strFlag(flags, "kind")
    const approvalId = strFlag(flags, "approval-id")
    const contentHash = strFlag(flags, "content-hash")
    if (kind === "decision" || approvalId !== undefined || contentHash !== undefined) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: decision notes cannot be recorded under RATTORNEY_WORK_TOKEN.",
          cause: "A single-task work token may only append handoff, problem, or info notes.",
          wayOut: `Use --kind handoff, problem, or info on \`rattorney task note ${id}\`.`,
        }),
        TASK_REFUSED,
      )
      return 1
    }
    if (kind !== undefined && !(NON_DECISION_NOTE_KINDS as readonly string[]).includes(kind)) {
      reportRefusal(unknownValueRefusal("note kind", kind, [...NON_DECISION_NOTE_KINDS]), TASK_REFUSED)
      return 2
    }
    try {
      const updated = await workClient.addNote(id, {
        text,
        ...(kind !== undefined ? { kind: kind as "handoff" | "problem" | "info" } : {}),
      })
      printResult(JSON.stringify(summarizeWorkTask(updated), null, 2))
      return 0
    } catch (err) {
      return failWorkCall(`adding the note to the task ${id}`, err)
    }
  }

  reportRefusal(
    refusalMessage({
      verdict: `REFUSED: "rattorney task ${sub}" is not allowed under RATTORNEY_WORK_TOKEN.`,
      cause: "A single-task work token can only read the bound task and record verification checks, focus steps, or non-decision notes.",
      wayOut: "Use one of: rattorney task show | verify | focus-step | note.",
    }),
    TASK_REFUSED,
  )
  return 1
}

/**
 * Dispatch a CLI invocation under `RATTORNEY_WORK_TOKEN` when present.
 *
 * Returns `undefined` when `RATTORNEY_WORK_TOKEN` is unset so normal store mode runs untouched.
 */
export async function maybeRunWorkTokenCli(params: {
  readonly group: string
  readonly sub: string | undefined
  readonly rest: string[]
  readonly argv: string[]
  readonly features: FeaturesConfig
  readonly defaultMcpSession: string
}): Promise<number | undefined> {
  if (!process.env.RATTORNEY_WORK_TOKEN?.trim()) return undefined

  let workConfig
  try {
    workConfig = resolveWorkTokenConfig(
      process.env,
      process.env.RATTORNEY_REMOTE_URL?.trim() ? undefined : loadConfig().store.remote_url,
    )
  } catch (err) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: RATTORNEY_WORK_TOKEN is set without a remote rattorney URL.",
        cause: err instanceof Error ? err.message : String(err),
        wayOut: "Set RATTORNEY_REMOTE_URL=<http-url> or unset RATTORNEY_WORK_TOKEN.",
      }),
      CLI_REFUSED,
      causeOf(err),
    )
    return 1
  }

  const workClient = createWorkHttpClient(workConfig!)
  if (params.group === "mcp") {
    const { flags } = parseArgs(params.argv.slice(1))
    const store = new MemoryStore()
    const session =
      strFlag(flags, "session") || process.env.RATTORNEY_SESSION_ID || params.defaultMcpSession
    const repoRoot = strFlag(flags, "repo") || process.cwd()
    const work = new WorkEngine(store)
    const engine = new RequestContractEngine(store, work)
    await runRattorneyMcpServer({
      engine,
      store,
      work,
      workClient,
      defaultSession: session,
      requireSession: flags["require-session"] === true,
      repoRoot,
      features: params.features,
      warn: (message) => reportWarning(message, MCP_WARNED),
    })
    return 0
  }

  if (params.group === "task") {
    if (!params.features.tasks) return refuseDisabledFeature("task", "tasks")
    return await runWorkTaskCommand(params.sub, params.rest, workClient, process.cwd())
  }

  reportRefusal(
    refusalMessage({
      verdict: `REFUSED: "rattorney ${params.group}${params.sub ? ` ${params.sub}` : ""}" is not allowed under RATTORNEY_WORK_TOKEN.`,
      cause: "A single-task work token can only read or record progress on its bound task via /work/tasks/:id/*.",
      wayOut: "Use `rattorney task show|verify|focus-step|note` or `rattorney mcp`.",
    }),
    CLI_REFUSED,
  )
  return 1
}
