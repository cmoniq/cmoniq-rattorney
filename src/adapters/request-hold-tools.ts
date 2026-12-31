import { acknowledgeMessage } from "../core/message-view.js"
import type { MessageRecord } from "../core/model.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import type { RequestToolHost, RequestToolResult } from "./request-tool-core.js"

/** Keep the same acknowledgement on both tool interfaces, including every request state. */
export function toolAcknowledgement(message: string, record?: MessageRecord, extra?: Record<string, unknown>): string {
  if (!record) return message
  const ack = extra ? { ...acknowledgeMessage(record), ...extra } : acknowledgeMessage(record)
  return `${message}\n${JSON.stringify(ack)}`
}

/** Add an `open` request hold on an existing request (`SRQ-RAT-226`). */
export async function runAddRequestHoldTool(
  args: Record<string, unknown>,
  host: RequestToolHost,
): Promise<RequestToolResult> {
  const session = host.session
  const res = await host.engine.addRequestHold({
    session,
    requestId: args.request as string | undefined,
    operation: args.operation,
    rawArgs: args,
  })
  if (res.violations?.length) reportInputRefusals(res.violations)
  if (res.ok && res.record) await host.publish?.(session, res.record)
  host.log?.(`rattorney: add-hold session_id=${session} ok=${res.ok}`)
  if (!res.ok) return { ok: false, text: res.message }
  return {
    ok: true,
    text: toolAcknowledgement(res.message, res.record, {
      ...(res.requestId ? { requestId: res.requestId } : {}),
      ...(res.hold ? { hold: res.hold } : {}),
    }),
  }
}

/** Lift an `open` request hold with verified provenance (`SRQ-RAT-226`). */
export async function runLiftRequestHoldTool(
  args: Record<string, unknown>,
  host: RequestToolHost,
): Promise<RequestToolResult> {
  const session = host.session
  const res = await host.engine.liftRequestHold({
    session,
    requestId: args.request,
    operation: args.operation,
    answer: args.answer,
    messageId: args.messageId,
    approvalId: args.approvalId,
    taskId: args.taskId,
    rawArgs: args,
  })
  if (res.violations?.length) reportInputRefusals(res.violations)
  if (res.ok && res.record) await host.publish?.(session, res.record)
  host.log?.(`rattorney: lift-hold session_id=${session} ok=${res.ok}`)
  if (!res.ok) return { ok: false, text: res.message }
  return {
    ok: true,
    text: toolAcknowledgement(res.message, res.record, {
      ...(res.requestId ? { requestId: res.requestId } : {}),
      ...(res.hold ? { hold: res.hold } : {}),
    }),
  }
}
