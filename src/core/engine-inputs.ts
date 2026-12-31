import type { Ambiguity } from "./model.js"

export interface ReadingRequestInput {
  title?: string
  "requested-action"?: string
  "expected-result"?: string
  "higher-goal"?: string
  ambiguity?: Ambiguity
  continues?: string
  /** The task this request belongs to; `null` opts out of the auto-inheritance. */
  taskId?: string | null
  /** The incident this request belongs to. */
  incidentId?: string
  /** The requirement ids that govern this request, e.g. ["SRQ-RAT-140", "UC-RAT-001"]. */
  requirements?: string[]
  /** The ids of the ontology concepts that govern this request, e.g. ["landing"]. */
  concepts?: string[]
  /** Operations held back pending an explicit developer answer (`SRQ-RAT-226`). */
  holds?: string[]
}

export interface DecisionInput {
  request: string
  kind: "accepted" | "superseded"
}

export interface LiftHoldInput {
  request: string
  operation: string
  answer: string
}

export interface RecordReadingInput {
  session: string
  facts?: string
  "self-disclosure"?: string
  mood?: unknown
  chat?: string
  requests?: ReadingRequestInput[]
  decisions?: DecisionInput[]
  liftHolds?: LiftHoldInput[]
}
