/**
 * The messages of a session and the answer of a request command (SRQ-RAT-178).
 *
 * What the agent reads goes into its context, so the view answers with the least that serves:
 * the full text of the governing message. Each option adds one part - the fields of a message,
 * the sources of its fields, the earlier messages that could govern, the messages that programs
 * sent - and `full` adds every part. The command line and the tools take the same names, so the
 * agent learns one vocabulary.
 */
import { canGovern, governingOf } from "./target-record.js"
import type { MessageReading, MessageRecord, RequestEntry } from "./model.js"

/** The parts a request for the messages of a session can name. */
export const MESSAGE_VIEW_PARTS = ["fields", "sources", "reading", "history", "all-origins"] as const
/** The option that names every part. */
export const FULL_VIEW_OPTION = "full"
/** Every option of the view: the names on the command line and in the tools. */
export const MESSAGE_VIEW_OPTIONS = [...MESSAGE_VIEW_PARTS, FULL_VIEW_OPTION] as const

export const MESSAGE_VIEW_USAGE = MESSAGE_VIEW_OPTIONS.map((option) => `[--${option}]`).join(" ")

export type MessageViewPart = (typeof MESSAGE_VIEW_PARTS)[number]

/** One message as the view shows it. */
export interface MessageView {
  id: string
  text: string
  state?: string
  index?: number
  origin?: string
  ide?: string
  fields?: Record<string, unknown>
  sources?: Record<string, unknown>
  message?: MessageReading
  requests?: RequestEntry[]
}

/** The parts the named options ask for; `full` names every part. */
export function partsOfOptions(isNamed: (option: string) => boolean): Set<MessageViewPart> {
  if (isNamed(FULL_VIEW_OPTION)) return new Set(MESSAGE_VIEW_PARTS)
  return new Set(MESSAGE_VIEW_PARTS.filter((part) => isNamed(part)))
}

/** The line of a session that has no message. */
export function noMessageText(session: string): string {
  return `No message is on record for the session "${session}".`
}

/**
 * The messages of a session as the parts ask for them.
 *
 * `records` are the messages of the session in the order of their stamps. Without a part the
 * answer is the full text of the governing message; with one it is the list of the messages
 * shown, as JSON. `history` shows the earlier messages that could govern; `all-origins` shows
 * the messages of every origin from the first message shown onwards, so the program messages
 * after the governing message are seen as well.
 */
export function renderMessageView(
  session: string,
  records: readonly MessageRecord[],
  parts: ReadonlySet<MessageViewPart>,
  asJson = false,
): string {
  const governing = governingOf(records)
  if (!governing) return asJson ? JSON.stringify({ session, messages: [] }, null, 2) : noMessageText(session)
  if (parts.size === 0) {
    return asJson
      ? JSON.stringify({ session, messages: [viewOf(governing, false, false, false)] }, null, 2)
      : governing.prompt
  }

  // History begins at the first user or unknown prompt. In a program-only
  // session the last prompt governs, but earlier programs are never user history.
  const history = parts.has("history")
  const programs = parts.has("all-origins")
  const first = history ? records.find(canGovern) ?? records[0] : governing
  const shown = records.slice(records.indexOf(first)).filter(
    (record) => record === governing || (canGovern(record) ? history : programs),
  )
  const withSources = parts.has("sources")
  const withFields = withSources || parts.has("fields")
  const withReading = parts.has("reading")
  const messages = shown.map((record) => viewOf(record, withFields, withSources, withReading))
  return JSON.stringify({ session, messages }, null, 2)
}

function viewOf(
  record: MessageRecord,
  withFields: boolean,
  withSources: boolean,
  withReading: boolean,
): MessageView {
  const view: MessageView = { id: record.id, text: record.prompt }
  if (withFields) {
    if (record.index !== undefined) view.index = record.index
    if (record.origin) view.origin = record.origin
    if (record.ide) view.ide = record.ide
    view.fields = record.fields ?? {}
  }
  if (withSources) view.sources = record.sources ?? {}
  if (withReading) {
    view.state = record.state
    if (record.message) view.message = record.message
    view.requests = record.requests
  }
  return view
}

/** The answer of a request command: the ids and the states of the message and of its requests. */
export interface MessageAck {
  id: string
  state: string
  requests: Array<{ id: string; state: string }>
}

/** The ids and the states of a message - what a request command answers instead of the message. */
export function acknowledgeMessage(record: MessageRecord): MessageAck {
  return {
    id: record.id,
    state: record.state,
    requests: record.requests.map((request) => ({ id: request.id, state: request.state })),
  }
}
