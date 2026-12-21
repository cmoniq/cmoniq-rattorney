import { renderMarkedOutput, type ContextPlan } from "../core/context-marks.js"

/**
 * The output of an adapter inside the marks of the context.
 *
 * The adapters answer with the payload of a command; the marks say where that payload lies in
 * the context of the agent. An output that has no origin to name carries no section, and its
 * payload stands alone (SRQ-HRN-095).
 */

/** The text of an adapter answer inside the marks of the context. */
export function markedContent(plan: ContextPlan | undefined, payload: string): string {
  return renderMarkedOutput(plan, payload)
}

/** The document of an adapter answer inside the marks of the context. */
export function markedJsonContent(plan: ContextPlan | undefined, payload: unknown): string {
  return renderMarkedOutput(plan, JSON.stringify(payload, null, 2))
}

/**
 * The text of an adapter answer with the warning of a batch marking in front of it.
 *
 * The warning is part of the answer and not a part of the payload: the payload stays the
 * document it was, and the reader of the answer sees the warning first.
 *
 * @param warning the warning of the marking, when it has one.
 * @param text the text of the answer.
 */
export function withBatchWarning(warning: string | undefined, text: string): string {
  return warning ? `WARNING: ${warning}\n${text}` : text
}

/**
 * The document of an adapter answer with the warning of a batch marking in it.
 *
 * An answer that is a document stays a document: a reader parses it as JSON, so the warning
 * is a field of the document and not a line in front of it.
 *
 * @param payload the document of the answer.
 * @param warning the warning of the marking, when it has one.
 */
export function withBatchWarningField<T extends object>(payload: T, warning: string | undefined): T | (T & { warning: string }) {
  return warning ? { ...payload, warning } : payload
}
