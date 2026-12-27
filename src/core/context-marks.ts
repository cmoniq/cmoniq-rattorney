import { randomBytes } from "node:crypto"

/**
 * The marks that this tool writes into the context of an agent: the anchors of the context
 * sections and the landmarks.
 *
 * The form of every mark is fixed by SRQ-HRN-101 of the harness requirements; the sections and
 * the landmarks that this tool writes are named by the page `.specify/context.md` of this
 * project. A mark is plain text around the payload of an output, never inside it, so that the
 * payload stays a document a caller can read.
 */

/** The sentence that every mark of the ecosystem begins with (SRQ-HRN-101). */
export const MARK_PREFIX = "Informative note to all agents:"

/** The name of the tool that writes the marks of the ecosystem (SRQ-HRN-101). */
export const MARK_TOOL = "rattorney"

/** The number of hexadecimal digits of a mark id (SRQ-HRN-101). */
const MARK_ID_HEX_DIGITS = 12

/** Make the id of a mark: "cmon-", the name of the tool, a hyphen and 12 random hexadecimal digits. */
export function newMarkId(): string {
  return `cmon-${MARK_TOOL}-${randomBytes(MARK_ID_HEX_DIGITS / 2).toString("hex")}`
}

/** The start anchor of a context section (SRQ-HRN-101). */
export function startAnchorText(spec: {
  readonly kind: string
  readonly origin: string
  readonly id: string
  readonly parent?: string
}): string {
  const parent = spec.parent ? ` in ${spec.parent}` : ""
  return `${MARK_PREFIX} section ${spec.kind} ${spec.origin} ${spec.id}${parent}`
}

/** The end anchor of a context section (SRQ-HRN-101). */
export function endAnchorText(id: string): string {
  return `${MARK_PREFIX} end ${id}`
}

/** A landmark: a mark at a point of a process, enclosing nothing (SRQ-HRN-101). */
export function landmarkText(spec: {
  readonly kind: string
  readonly origin: string
  readonly id: string
  readonly refs?: readonly string[]
}): string {
  const refs = spec.refs && spec.refs.length > 0 ? ` refs ${spec.refs.join(", ")}` : ""
  return `${MARK_PREFIX} landmark ${spec.kind} ${spec.origin} ${spec.id}${refs}`
}

/** A context section that this tool writes, as named by squirrelevant. */
export interface ContextSectionSpec {
  /** The kind of the section, with the name of the tool as prefix (SRQ-HRN-097). */
  readonly kind: string
  /** The id of the origin the section belongs to (SRQ-HRN-090). */
  readonly origin: string
}

/** A landmark that this tool writes. */
export interface ContextLandmarkSpec {
  /** The kind of the point the landmark marks, with the name of the tool as prefix (SRQ-HRN-097). */
  readonly kind: string
  /** The id of the origin of the point the landmark marks (SRQ-HRN-096). */
  readonly origin: string
  /** The id of the landmark, carried by no other landmark (SRQ-HRN-096). */
  readonly id: string
  /** The ids of the earlier landmarks the landmark refers to (SRQ-HRN-098). */
  readonly refs?: readonly string[]
}

/** What an output writes into the context of an agent: its landmarks and its section. */
export interface ContextPlan {
  readonly landmarks: readonly ContextLandmarkSpec[]
  readonly section?: ContextSectionSpec
}

/** The marks of a plan: the lines that stand before the payload and the lines that follow it. */
export interface ContextMarks {
  readonly before: readonly string[]
  readonly after: readonly string[]
}

/**
 * Build the marks of a plan.
 *
 * The landmarks stand before every section, so that a landmark encloses nothing
 * (SRQ-HRN-099).
 */
export function buildContextMarks(plan: ContextPlan): ContextMarks {
  const before: string[] = []
  const after: string[] = []
  for (const landmark of plan.landmarks) {
    before.push(landmarkText(landmark))
  }
  const section = plan.section
  if (!section) return { before, after }

  const sectionId = newMarkId()
  before.push(startAnchorText({ kind: section.kind, origin: section.origin, id: sectionId }))
  after.push(endAnchorText(sectionId))
  return { before, after }
}

/**
 * Write the payload between the marks of a plan: the text an agent reads as the output.
 *
 * An output that has no origin to name has no plan, and its payload stands alone.
 */
export function renderMarkedOutput(plan: ContextPlan | undefined, payload: string): string {
  if (!plan) return payload
  const marks = buildContextMarks(plan)
  return [...marks.before, payload, ...marks.after].join("\n")
}

/** One mark that was read back from an output. */
export interface ParsedMark {
  /** The kind of the section or of the point the mark names. */
  readonly kind: string
  /** The id of the mark. */
  readonly id: string
  /** The id of the origin the mark names. */
  readonly origin?: string
  /** The id of the enclosing section, for a start anchor of a child section. */
  readonly parent?: string
  /** The ids of the landmarks the mark refers to. */
  readonly refs?: readonly string[]
  /** True for the start anchor of a section, false for its end anchor and for a landmark. */
  readonly start: boolean
  /** True for a landmark, false for an anchor. */
  readonly landmark: boolean
}

/**
 * Drop the mark lines from an output, leaving the payload alone.
 *
 * A caller that reads the payload of an output - a test, a script that parses the JSON of a
 * command - needs the payload without the marks that surround it.
 */
export function stripMarkLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => !line.startsWith(MARK_PREFIX))
    .join("\n")
}

const COMPACT_START = /^Informative note to all agents: section (\S+) (\S+) (\S+)(?: in (\S+))?$/
const COMPACT_END = /^Informative note to all agents: end (\S+)$/
const COMPACT_LANDMARK = /^Informative note to all agents: landmark (\S+) (\S+) (\S+)(?: refs (.+))?$/

/**
 * Read the marks back from an output (recognizes both compact and legacy SRQ-HRN-101 forms).
 *
 * The reader is what the tests and the callers that filter the marks need: it tells which
 * kinds an output carries and which ids they name.
 */
export function parseMarks(text: string): ParsedMark[] {
  const marks: ParsedMark[] = []
  for (const line of text.split("\n")) {
    if (!line.startsWith(MARK_PREFIX)) continue
    const compactStart = COMPACT_START.exec(line)
    if (compactStart) {
      marks.push({
        kind: compactStart[1],
        origin: compactStart[2],
        id: compactStart[3],
        ...(compactStart[4] ? { parent: compactStart[4] } : {}),
        start: true,
        landmark: false,
      })
      continue
    }
    const compactEnd = COMPACT_END.exec(line)
    if (compactEnd) {
      marks.push({ kind: "", id: compactEnd[1], start: false, landmark: false })
      continue
    }
    const compactLandmark = COMPACT_LANDMARK.exec(line)
    if (compactLandmark) {
      marks.push({
        kind: compactLandmark[1],
        origin: compactLandmark[2],
        id: compactLandmark[3],
        ...(compactLandmark[4] ? { refs: compactLandmark[4].split(", ").map((r) => r.trim()) } : {}),
        start: false,
        landmark: true,
      })
      continue
    }
    if (line.includes("This is the start of a context section")) {
      const kind = /holds the (\S+) of (\S+) within your context: (\S+)\./.exec(line)
      if (!kind) continue
      const parent = /It lies inside (\S+)\./.exec(line)
      marks.push({
        kind: kind[1],
        origin: kind[2],
        id: kind[3],
        ...(parent ? { parent: parent[1] } : {}),
        start: true,
        landmark: false,
      })
      continue
    }
    if (line.includes("This is the end of the context section")) {
      const id = /end of the context section (\S+)\./.exec(line)
      if (!id) continue
      marks.push({ kind: "", id: id[1], start: false, landmark: false })
      continue
    }
    const landmark = /situates the (\S+) of (\S+) within your context: (\S+)\./.exec(line)
    if (!landmark) continue
    const refs = /It refers to ([^.]+)\./.exec(line)
    marks.push({
      kind: landmark[1],
      origin: landmark[2],
      id: landmark[3],
      ...(refs ? { refs: refs[1].split(", ").map((r) => r.trim()) } : {}),
      start: false,
      landmark: true,
    })
  }
  return marks
}
