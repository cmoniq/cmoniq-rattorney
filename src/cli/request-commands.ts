import { withRequestIdContext } from "../logging/context.js"
import type { RequestContractEngine, RecordReadingInput } from "../core/engine.js"
import { createContractPublisher } from "../adapters/contract-publisher.js"
import { validateAndApproveRequest } from "../hooks/validate-and-approve.js"
import { gitRepoRoot } from "../hooks/git-checkout.js"
import {
  decisionPlan,
  questionPlan,
  readingPlan,
  verdictPlan,
} from "../core/context-plans.js"
import type { Store } from "../store/types.js"
import { boolFlag, listFlag, parseArgs, readStdin, strFlag } from "./args.js"
import { isJsonValueCommand, splitJsonFlag } from "./json-flag.js"
import { printJsonWithMarks } from "./context-output.js"
import {
  commitReadingFocus,
  readingFocusReminderIfNeeded,
  validateReadingFocus,
} from "../adapters/session-focus-gate.js"
import { carryFocusToReading } from "../adapters/carry-focus.js"
import { claimNamedTasks } from "../adapters/claim-named-tasks.js"
import { askForCurrentRequest, moveFocusAfterValidation } from "../adapters/current-request.js"
import { withReplyContents } from "../adapters/reply-contents.js"
import { parseNoReplyJsonFlag } from "../core/no-reply-default.js"
import { buildOpenRequestTriageViews } from "../core/request-triage.js"
import { acknowledgeMessage, partsOfOptions, renderMessageView } from "../core/message-view.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { usageRefusal, missingFlagRefusal } from "../logging/refusal-message.js"
import { REQUEST_REFUSED } from "../logging/events.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { agentSessionOf } from "@cmoniq/cmoniq-ide-adapter"
import { runRequestHoldSubcommand } from "./request-hold-commands.js"

/**
 * The request group of the CLI: the commands that write to the contract of a session.
 *
 * The group lives in its own module so that the CLI file keeps the shape of the program and
 * the commands of the contract stay together. Every command that changes the contract
 * publishes the state of the session to the rizzstructions service: the service decides what
 * is due for the session, and it can only do that with a state that is current.
 */

/** What the commands of the contract need. */
export interface RequestCommandDeps {
  /** The engine that holds the records of the sessions. */
  readonly engine: RequestContractEngine
  /** The store the engine writes to. */
  readonly store: Store
}

/**
 * Publish the contract state of the session to the rizzstructions service.
 *
 * The publication is best-effort: a service that is not there costs the phase of the
 * request, nothing more. The offline mode of the store is a state of the contract and not a
 * failure - the publisher carries it in the snapshot.
 */
/** The root of the checkout the command runs in; `undefined` outside a git checkout. */
function checkoutOfCwd(): string | undefined {
  try {
    return gitRepoRoot(process.cwd()) || undefined
  } catch {
    return undefined
  }
}

async function publishContractState(session: string, deps: RequestCommandDeps): Promise<void> {
  if (!session) return
  const publisher = createContractPublisher({ engine: deps.engine, store: deps.store })
  await publisher.publish(session)
}

/** Run the command of the request group. */
/** The arguments of the request group, parsed once for every subcommand. */
interface RequestCommandArgs {
  flags: Record<string, string | boolean>
  multi: Record<string, string[]>
  positional: string[]
  json: boolean
}

export async function runRequestCommand(
  sub: string | undefined,
  rest: string[],
  deps: RequestCommandDeps,
): Promise<number> {
  const split = isJsonValueCommand("request", sub) ? { json: false, argv: rest } : splitJsonFlag(rest)
  const { flags, multi, positional } = parseArgs(split.argv)

  // The request of the command names the lines that the command writes.
  return withRequestIdContext(strFlag(flags, "request"), () =>
    runRequestSubcommand(sub, { flags, multi, positional, json: split.json }, deps),
  )
}

/** The subcommand of the request group, inside the context of the request it belongs to. */
async function runRequestSubcommand(
  sub: string | undefined,
  args: RequestCommandArgs,
  deps: RequestCommandDeps,
): Promise<number> {
  const { flags, multi, positional, json } = args
  const session = strFlag(flags, "session") || agentSessionOf()
  if (sub === undefined) {
    reportRefusal(usageRefusal("request", "rattorney request <prompt|reading|clarify|question|validation|response|status|session|thread|open|close|hold> [options]"), REQUEST_REFUSED)
    return 2
  }

  if (sub === "hold") {
    return await runRequestHoldSubcommand(args, deps)
  }

  if (sub === "prompt") {
    const text = strFlag(flags, "text") || readStdin()
    if (!session || !text.trim()) {
      reportRefusal(usageRefusal("request prompt", "rattorney request prompt --session <id> --text \"<prompt>\""), REQUEST_REFUSED)
      return 2
    }
    const saved = await deps.engine.recordPrompt({ session, prompt: text, repo: strFlag(flags, "repo") })
    printResult(JSON.stringify({ ok: true, record: acknowledgeMessage(saved) }, null, 2))
    await publishContractState(session, deps)
    return 0
  }

  if (sub === "reading") {
    if (!session) {
      reportRefusal(missingFlagRefusal("request", "--session <id>", "The command was called without the session it belongs to.", "  rattorney request status --session <id>"), REQUEST_REFUSED)
      return 2
    }
    const rawJson = strFlag(flags, "json") || (flags.stdin ? readStdin() : undefined)
    let focusArg: unknown
    let payload: RecordReadingInput
    if (rawJson) {
      const parsed = JSON.parse(rawJson) as Record<string, unknown>
      const { focus, ...rest } = parsed
      focusArg = focus
      payload = { ...rest, session }
    } else {
      payload = {
        session,
        ...(strFlag(flags, "facts") ? { facts: strFlag(flags, "facts") } : {}),
        ...(strFlag(flags, "self-disclosure") ? { "self-disclosure": strFlag(flags, "self-disclosure") } : {}),
        ...(strFlag(flags, "chat") ? { chat: strFlag(flags, "chat") } : {}),
      }
    }
    const focusCheck = validateReadingFocus(session, focusArg)
    if (!focusCheck.ok) {
      printResult(JSON.stringify({ ok: false, message: focusCheck.message }, null, 2))
      return 1
    }
    const res = await deps.engine.recordReading(payload)
    if (res.violations?.length) reportInputRefusals(res.violations)
    // The claim comes first: it ends the focus of the task before it.
    const taskClaims = res.ok ? await claimNamedTasks(deps.store, session, payload.requests) : undefined
    if (res.ok && focusCheck.pending) {
      commitReadingFocus(session, focusCheck.pending, res.raisedIds ?? [])
    }
    const carriedFocus =
      res.ok && !focusCheck.pending ? await carryFocusToReading(deps.engine, session, res.raisedIds) : undefined
    const focusReminder =
      res.ok && focusCheck.pending === undefined
        ? readingFocusReminderIfNeeded(session, res.record, res.raisedIds)
        : undefined
    const currentRequestQuestion = res.ok ? await askForCurrentRequest(deps.engine, session) : undefined
    // A refused reading has no message to situate, so it carries no section.
    if (!res.record) {
      printResult(JSON.stringify(res, null, 2))
    } else {
      printJsonWithMarks(
        readingPlan({
          record: res.record,
          raisedIds: res.raisedIds,
          appliedDecisions: res.appliedDecisions,
        }),
        {
          ...res,
          ...(res.ok ? { message: await withReplyContents(res.message, deps.engine, session, []) } : {}),
          ...(taskClaims ? { taskClaims } : {}),
          ...(carriedFocus ? { carriedFocus } : {}),
          ...(focusReminder ? { focusReminder } : {}),
          ...(currentRequestQuestion ? { currentRequestQuestion } : {}),
          record: acknowledgeMessage(res.record),
        },
      )
    }
    await publishContractState(session, deps)
    return res.ok ? 0 : 1
  }

  if (sub === "clarify" || sub === "question") {
    const rawJson = strFlag(flags, "json") || (flags.stdin ? readStdin() : undefined)
    let questions: string[] = [...(multi.question ?? [])]
    let blockedPaths: unknown =
      (multi["blocked-path"]?.length ?? 0) > 0 ? [...(multi["blocked-path"] ?? [])] : undefined
    let onNoReply: unknown
    if (rawJson) {
      const parsed = JSON.parse(rawJson) as {
        question?: string
        questions?: string[]
        blockedPaths?: unknown
        onNoReply?: unknown
      }
      if (Array.isArray(parsed.questions)) questions.push(...parsed.questions)
      if (typeof parsed.question === "string") questions.push(parsed.question)
      if (parsed.blockedPaths !== undefined) {
        if (Array.isArray(parsed.blockedPaths) && Array.isArray(blockedPaths)) {
          blockedPaths = [...blockedPaths, ...parsed.blockedPaths]
        } else {
          blockedPaths = parsed.blockedPaths
        }
      }
      if (parsed.onNoReply !== undefined) onNoReply = parsed.onNoReply
    }
    const rawNoReply = strFlag(flags, "on-no-reply")
    if (rawNoReply !== undefined) {
      const parsed = parseNoReplyJsonFlag(rawNoReply)
      if (!parsed.ok) {
        reportRefusal(usageRefusal(sub === "question" ? "request question" : "request clarify", parsed.message), REQUEST_REFUSED)
        return 2
      }
      onNoReply = parsed.value
    }
    if (!session || questions.length === 0) {
      // The refusal names the command that was called: `request question` is its own command.
      const name = sub === "question" ? "request question" : "request clarify"
      reportRefusal(
        usageRefusal(name, `rattorney ${name} --session <id> [--request <id>] --question "<q1>" [--question "<q2>"] [--blocked-path "<path>"]`),
        REQUEST_REFUSED,
      )
      return 2
    }
    const res = await deps.engine.recordQuestion({
      session,
      questions,
      requestId: strFlag(flags, "request"),
      ...(blockedPaths !== undefined ? { blockedPaths } : {}),
      ...(onNoReply !== undefined ? { onNoReply } : {}),
    })
    if (res.violations?.length) reportInputRefusals(res.violations)
    printJsonWithMarks(
      questionPlan({ requestId: res.requestId, questions: res.questions ?? [] }),
      {
        ok: res.ok,
        message: await withReplyContents(res.message, deps.engine, session, res.ok && res.requestId ? [res.requestId] : []),
        requestId: res.requestId,
        ...(res.blockedPaths ? { blockedPaths: res.blockedPaths } : {}),
        ...(res.record ? { record: acknowledgeMessage(res.record) } : {}),
      },
    )
    await publishContractState(session, deps)
    return res.ok ? 0 : 1
  }

  if (sub === "validation") {
    const verdict = strFlag(flags, "verdict")
    if (!session || !verdict) {
      reportRefusal(usageRefusal("request validation", "rattorney request validation --session <id> [--request <id>] --verdict completed|judgement-needed [--expected-result \"...\"] [--evidence \"...\"] [--paths <a,b>] [--repo <dir>]"), REQUEST_REFUSED)
      return 2
    }
    const requestId = strFlag(flags, "request")
    const rawNoReply = strFlag(flags, "on-no-reply")
    let onNoReply: unknown
    if (rawNoReply !== undefined) {
      const parsed = parseNoReplyJsonFlag(rawNoReply)
      if (!parsed.ok) {
        reportRefusal(usageRefusal("request validation", parsed.message), REQUEST_REFUSED)
        return 2
      }
      onNoReply = parsed.value
    }
    // The validation is the approval: it covers the tree and the paths of the commit that
    // follows. The paths come from the session's record, or from the caller that knows them.
    const res = await validateAndApproveRequest(deps.engine, deps.store, {
      session,
      requestId,
      verdict: verdict as "completed" | "judgement-needed",
      expectedResult: strFlag(flags, "expected-result"),
      evidence: strFlag(flags, "evidence"),
      // The checkout the command runs in, before the checkout the message arrived in: a session
      // that moved into its worktree validates the tree of that worktree, and the commit gate of
      // that worktree reads the approval from its own slot.
      repoRoot: strFlag(flags, "repo") || checkoutOfCwd(),
      paths: listFlag(flags, "paths"),
      ...(onNoReply !== undefined ? { onNoReply } : {}),
    })
    await moveFocusAfterValidation(deps.engine, session)
    const currentRequestQuestion = res.ok ? await askForCurrentRequest(deps.engine, session) : undefined
    printJsonWithMarks(
      verdictPlan({ requestId: res.requestId ?? requestId ?? "" }),
      {
        ok: res.ok,
        message: await withReplyContents(res.message, deps.engine, session, res.ok && res.requestId ? [res.requestId] : []),
        ...(res.record ? { record: acknowledgeMessage(res.record) } : {}),
        ...(res.approvalNote ? { note: res.approvalNote } : {}),
        ...(currentRequestQuestion ? { currentRequestQuestion } : {}),
      },
    )
    await publishContractState(session, deps)
    return res.ok ? 0 : 1
  }

  if (sub === "response") {
    const text = strFlag(flags, "text") || readStdin()
    if (!session || !text.trim()) {
      reportRefusal(usageRefusal("request response", "rattorney request response --session <id> --text \"<response>\""), REQUEST_REFUSED)
      return 2
    }
    const res = await deps.engine.recordResponse({ session, response: text })
    await publishContractState(session, deps)
    printResult(JSON.stringify(res ? { ok: true, record: acknowledgeMessage(res) } : { ok: false, message: "No open record" }, null, 2))
    return res ? 0 : 1
  }

  if (sub === "status") {
    if (!session) {
      reportRefusal(missingFlagRefusal("request", "--session <id>", "The command was called without the session it belongs to.", "  rattorney request status --session <id>"), REQUEST_REFUSED)
      return 2
    }
    const rec = await deps.engine.governingRecord(session)
    printResult(JSON.stringify(rec ?? { open: false }, null, 2))
    return 0
  }

  if (sub === "session") {
    if (!session) {
      reportRefusal(missingFlagRefusal("request", "--session <id>", "The command was called without the session it belongs to.", "  rattorney request status --session <id>"), REQUEST_REFUSED)
      return 2
    }
    // SRQ-RAT-178: the full text of the governing message; each option adds the part it names.
    const parts = partsOfOptions((option) => flags[option] === true)
    printResult(renderMessageView(session, await deps.engine.viewSession(session), parts, json || boolFlag(flags, "as-json")))
    return 0
  }

  if (sub === "thread") {
    const requestId = strFlag(flags, "request") || positional[0]
    if (!requestId) {
      reportRefusal(usageRefusal("request thread", "rattorney request thread (<id> | --request <id>)"), REQUEST_REFUSED)
      return 2
    }
    printResult(JSON.stringify({ request: requestId, chain: await deps.engine.viewThread(requestId) }, null, 2))
    return 0
  }

  if (sub === "open") {
    const open = boolFlag(flags, "triage")
      ? await buildOpenRequestTriageViews(deps.store, session || undefined)
      : await deps.engine.viewOpen(session || undefined)
    printResult(JSON.stringify({ open }, null, 2))
    return 0
  }

  if (sub === "close") {
    const kind = strFlag(flags, "kind") as "accepted" | "superseded" | undefined
    const idsRaw = strFlag(flags, "ids") || ""
    const requestIds = idsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
    if (!kind || (kind !== "accepted" && kind !== "superseded") || requestIds.length === 0) {
      reportRefusal(usageRefusal("request close", "rattorney request close --kind accepted|superseded --ids <id1,id2>"), REQUEST_REFUSED)
      return 2
    }
    const res = await deps.engine.closeRequests({ requestIds, kind, reason: strFlag(flags, "reason") })
    await publishContractState(session, deps)
    printJsonWithMarks(decisionPlan(res.closed), res)
    return 0
  }

  // Every subcommand of the group is answered above: the level model refuses a word the
  // request group does not know before the dispatch.
  return 2
}
