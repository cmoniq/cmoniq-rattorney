import { agentSessionOf } from "@cmoniq/cmoniq-ide-adapter"
import { createContractPublisher } from "../adapters/contract-publisher.js"
import { acknowledgeMessage } from "../core/message-view.js"
import { REQUEST_REFUSED } from "../logging/events.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { missingFlagRefusal, usageRefusal } from "../logging/refusal-message.js"
import { boolFlag, strFlag } from "./args.js"
import type { RequestCommandDeps } from "./request-commands.js"

/** Dispatch `rattorney request hold <add|lift|list>` (`SRQ-RAT-226`). */
export async function runRequestHoldSubcommand(
  args: { readonly flags: Record<string, string | boolean>; readonly positional: string[] },
  deps: RequestCommandDeps,
): Promise<number> {
  const { flags, positional } = args
  const action = positional[0]
  if (!action) {
    reportRefusal(usageRefusal("request hold", "rattorney request hold <add|lift|list> [options]"), REQUEST_REFUSED)
    return 2
  }
  if (positional.length > 1) {
    reportRefusal(
      `ERROR: rattorney request hold ${action} takes no positional arguments, but got extra: ${positional.slice(1).join(", ")}`,
      REQUEST_REFUSED,
    )
    return 2
  }

  const explicitSession = strFlag(flags, "session")
  const session = explicitSession || agentSessionOf()
  const publish = async (targetSession: string): Promise<void> => {
    if (!targetSession) return
    await createContractPublisher({ engine: deps.engine, store: deps.store }).publish(targetSession)
  }

  if (action === "add") {
    if (flags.operation === undefined) {
      reportRefusal(
        usageRefusal("request hold add", 'rattorney request hold add --operation "<operation>" [--request <id>] [--session <id>]'),
        REQUEST_REFUSED,
      )
      return 2
    }
    const requestId = strFlag(flags, "request")
    if (!requestId && !session) {
      reportRefusal(
        missingFlagRefusal(
          "request hold add",
          "--session <id>",
          "The command needs --session <id> (or --request <id>) to locate the target request.",
          '  rattorney request hold add --session <id> --operation "<operation>"',
        ),
        REQUEST_REFUSED,
      )
      return 2
    }
    const res = await deps.engine.addRequestHold({
      session: session || "",
      ...(requestId !== undefined ? { requestId } : {}),
      operation: typeof flags.operation === "string" ? flags.operation : "",
    })
    if (res.violations?.length) reportInputRefusals(res.violations)
    if (!res.ok) {
      printResult(JSON.stringify(res, null, 2))
      return 1
    }
    await publish(session || res.record?.session || "")
    printResult(
      JSON.stringify(
        {
          ok: true,
          message: res.message,
          requestId: res.requestId,
          hold: res.hold,
          ...(res.record ? { record: acknowledgeMessage(res.record) } : {}),
        },
        null,
        2,
      ),
    )
    return 0
  }

  if (action === "lift") {
    if (flags.request === undefined || flags.operation === undefined || flags.answer === undefined) {
      reportRefusal(
        usageRefusal(
          "request hold lift",
          'rattorney request hold lift --request <id> --operation "<operation>" --answer "<text>" [--message <msg-id> | --approval <approval-id> [--task <task-id>]] [--session <id>]',
        ),
        REQUEST_REFUSED,
      )
      return 2
    }
    const res = await deps.engine.liftRequestHold({
      session: session || "",
      requestId: typeof flags.request === "string" ? flags.request : "",
      operation: typeof flags.operation === "string" ? flags.operation : "",
      answer: typeof flags.answer === "string" ? flags.answer : "",
      ...(flags.message !== undefined ? { messageId: typeof flags.message === "string" ? flags.message : "" } : {}),
      ...(flags.approval !== undefined ? { approvalId: typeof flags.approval === "string" ? flags.approval : "" } : {}),
      ...(flags.task !== undefined ? { taskId: typeof flags.task === "string" ? flags.task : "" } : {}),
    })
    if (res.violations?.length) reportInputRefusals(res.violations)
    if (!res.ok) {
      printResult(JSON.stringify(res, null, 2))
      return 1
    }
    await publish(session || res.record?.session || "")
    printResult(
      JSON.stringify(
        {
          ok: true,
          message: res.message,
          requestId: res.requestId,
          hold: res.hold,
          ...(res.record ? { record: acknowledgeMessage(res.record) } : {}),
        },
        null,
        2,
      ),
    )
    return 0
  }

  if (action === "list") {
    const taskId = strFlag(flags, "task")
    const includeAll = boolFlag(flags, "all")
    const res = await deps.engine.listRequestHolds({
      ...(explicitSession ? { session: explicitSession } : {}),
      ...(taskId !== undefined ? { taskId } : {}),
      includeAll,
    })
    if (!res.ok) {
      reportRefusal(`ERROR: ${res.message}`, REQUEST_REFUSED)
      return 1
    }
    printResult(JSON.stringify({ holds: res.holds }, null, 2))
    return 0
  }

  reportRefusal(usageRefusal("request hold", "rattorney request hold <add|lift|list> [options]"), REQUEST_REFUSED)
  return 2
}
