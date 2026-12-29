import type { TaskNote, TaskNoteKind } from "./work-model.js"

/** All supported task note kinds (`SRQ-RAT-204`). */
export const TASK_NOTE_KINDS: readonly TaskNoteKind[] = ["handoff", "problem", "info", "decision"]

/** Non-decision task note kinds permitted for `work` tokens (`SRQ-RAT-203`). */
export const NON_DECISION_NOTE_KINDS: readonly TaskNoteKind[] = ["handoff", "problem", "info"]

/** Exact format required for `decision` note `contentHash` (64 lowercase hex SHA-256). */
export const DECISION_CONTENT_HASH_RULE = /^[0-9a-f]{64}$/

export interface ValidatedTaskNoteInput {
  readonly text: string
  readonly kind?: TaskNoteKind
  readonly approvalId?: string
  readonly contentHash?: string
}

export type TaskNoteValidation =
  | { readonly ok: true; readonly value: ValidatedTaskNoteInput }
  | { readonly ok: false; readonly detail: string }

/**
 * Validate task note inputs, enforcing structured `approvalId` and 64-char lowercase hex
 * SHA-256 `contentHash` on every `decision` note (`SRQ-RAT-204`).
 */
export function validateTaskNoteInput(input: {
  readonly text: unknown
  readonly kind?: unknown
  readonly approvalId?: unknown
  readonly contentHash?: unknown
}): TaskNoteValidation {
  if (typeof input.text !== "string" || input.text.trim() === "") {
    return { ok: false, detail: "A task note requires a non-empty text." }
  }
  let kind: TaskNoteKind | undefined
  if (input.kind !== undefined) {
    if (typeof input.kind !== "string" || !(TASK_NOTE_KINDS as readonly string[]).includes(input.kind)) {
      return {
        ok: false,
        detail: `Unknown task note kind "${String(input.kind)}"; expected one of: ${TASK_NOTE_KINDS.join(", ")}.`,
      }
    }
    kind = input.kind as TaskNoteKind
  }

  if (kind === "decision") {
    if (typeof input.approvalId !== "string" || input.approvalId.trim() === "") {
      return {
        ok: false,
        detail: "A decision note requires a non-empty approvalId string.",
      }
    }
    if (typeof input.contentHash !== "string" || !DECISION_CONTENT_HASH_RULE.test(input.contentHash)) {
      return {
        ok: false,
        detail:
          "A decision note requires a 64-character lowercase hexadecimal SHA-256 contentHash.",
      }
    }
    return {
      ok: true,
      value: {
        text: input.text,
        kind: "decision",
        approvalId: input.approvalId.trim(),
        contentHash: input.contentHash,
      },
    }
  }

  if (input.approvalId !== undefined || input.contentHash !== undefined) {
    return {
      ok: false,
      detail: 'approvalId and contentHash are only allowed on notes with kind "decision".',
    }
  }

  return {
    ok: true,
    value: {
      text: input.text,
      ...(kind !== undefined ? { kind } : {}),
    },
  }
}

/** Find a recorded `decision` note matching both `(approvalId, contentHash)` (`SRQ-RAT-202`). */
export function findDecisionNote(
  notes: readonly TaskNote[],
  approvalId: string,
  contentHash: string,
): TaskNote | undefined {
  return notes.find(
    (note) =>
      note.kind === "decision" &&
      note.approvalId === approvalId &&
      note.contentHash === contentHash,
  )
}

/** Find any recorded `decision` note carrying `approvalId` regardless of hash. */
export function findDecisionNoteByApprovalId(
  notes: readonly TaskNote[],
  approvalId: string,
): TaskNote | undefined {
  return notes.find((note) => note.kind === "decision" && note.approvalId === approvalId)
}

/**
 * The notes of a task after one more note was written.
 *
 * A non-decision note that repeats the last note of the task - the same kind and the same
 * text - counts on that last note instead of joining it (`SRQ-RAT-189`). `decision` notes
 * never repeat-fold so distinct approvals always remain distinct records (`SRQ-RAT-204`).
 */
export function appendNote(notes: readonly TaskNote[], note: TaskNote): TaskNote[] {
  const last = notes[notes.length - 1]
  if (
    note.kind !== "decision" &&
    last &&
    last.kind !== "decision" &&
    last.kind === note.kind &&
    last.text === note.text
  ) {
    return [
      ...notes.slice(0, -1),
      { ...last, count: (last.count ?? 1) + 1, lastRepeatAt: note.at },
    ]
  }
  return [...notes, note]
}
