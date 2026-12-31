import type { AnyValidationVerdict } from "../core/model.js"
import { equalNoReplyInputs } from "../core/no-reply-default.js"
import { normalizeRequestId } from "../core/target-record.js"

/** One entry of a validation batch, with every piece of evidence the call gave for its request. */
export interface BatchValidation {
  readonly given: string
  readonly verdict: AnyValidationVerdict
  readonly expectedResult: string | undefined
  readonly evidence: string | undefined
  readonly onNoReply?: unknown
}

/**
 * Join the entries of a batch that name the same request.
 *
 * Entries that disagree on the verdict or on the expected result cannot be joined: the answer is
 * the refusal, and nothing of the call is recorded.
 */
export function joinBatchByRequest(entries: readonly BatchValidation[]): BatchValidation[] | { readonly refusal: string } {
  const joined = new Map<string, BatchValidation>()
  for (const entry of entries) {
    const id = normalizeRequestId(entry.given)
    const earlier = joined.get(id)
    if (!earlier) {
      joined.set(id, entry)
      continue
    }
    const expectedResult = earlier.expectedResult ?? entry.expectedResult
    const onNoReply = earlier.onNoReply ?? entry.onNoReply
    if (
      earlier.verdict !== entry.verdict ||
      (entry.expectedResult ?? expectedResult) !== expectedResult ||
      (earlier.onNoReply !== undefined && entry.onNoReply !== undefined && !equalNoReplyInputs(earlier.onNoReply, entry.onNoReply))
    ) {
      return {
        refusal:
          `Validation rejected: "validations" names request "${id}" several times with a different verdict, expected-result, or onNoReply, ` +
          "and nothing was recorded. Pass one entry for the request, with one verdict and all of its evidence.",
      }
    }
    const evidence = [earlier.evidence, entry.evidence].filter((text) => text?.trim()).join("\n") || undefined
    joined.set(id, { ...earlier, expectedResult, evidence, ...(onNoReply !== undefined ? { onNoReply } : {}) })
  }
  return [...joined.values()]
}

/** Read one entry of `validations`; an entry without a request takes `fallbackId`, and one without a verdict is none. */
export function readBatchEntry(
  item: Record<string, unknown> | undefined,
  fallbackId: string | undefined,
): BatchValidation | undefined {
  const verdict = typeof item?.verdict === "string" ? (item.verdict as AnyValidationVerdict) : undefined
  const given = (typeof item?.request === "string" ? item.request.trim() : "") || fallbackId
  if (!item || !given || !verdict) return undefined
  return {
    given,
    verdict,
    expectedResult: typeof item["expected-result"] === "string" ? item["expected-result"] : undefined,
    evidence: typeof item.evidence === "string" ? item.evidence : undefined,
    ...(item.onNoReply !== undefined ? { onNoReply: item.onNoReply } : {}),
  }
}
