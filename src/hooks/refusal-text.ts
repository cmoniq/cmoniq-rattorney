/**
 * The refusal of a commit whose approval store could not be reached.
 *
 * The text lives in a module of its own: three gates print it (the pre-commit gate, the
 * pending record of the pre-commit gate and the pre-push gate), and the way out of an
 * offline refusal is built on top of it (`offline-recovery.ts`).
 */

import { StoreAuthError, type Store } from "../store/types.js"

/**
 * The emergency procedure that applies when the remote approval store cannot be reached.
 *
 * Configurable via `RATTORNEY_OFFLINE_PROCEDURE` so external installations can point to their
 * own recovery runbook.
 */
export const BOARD_DOWN_PROCEDURE =
  process.env.RATTORNEY_OFFLINE_PROCEDURE?.trim() ||
  "run 'rattorney sync' once the approval store is reachable, or consult your offline recovery procedure"

/**
 * The refusal of a commit whose approval store could not be reached.
 *
 * The gate fails closed (D14): a commit without a recorded approval is not published. The
 * message names the endpoint that could not be reached and the procedure that applies, so
 * that the reader does not have to guess what to do next - and it never reads like a warning
 * that a commit could slip through.
 */
export function formatStoreUnavailableRefusal(
  context: string,
  err: unknown,
  store?: Store,
  headline = "The approval store could not be reached:",
): string {
  const detail = err instanceof Error ? err.message : String(err)
  const endpoint = store?.endpoint?.trim() || "(the store named no endpoint)"
  const lines = [
    "",
    `REFUSED by request-contract-attorney (${context}, fail-closed).`,
    "",
    headline,
    `  ${detail}`,
    "",
    `Unreachable endpoint: ${endpoint}`,
  ]
  if (err instanceof StoreAuthError) {
    lines.push("The service refused the API token - the request never reached the documents.")
  }
  lines.push(
    "The commit gate failed closed: a commit without a recorded approval is not published.",
    "",
    `The emergency procedure: ${BOARD_DOWN_PROCEDURE}.`,
    "",
  )
  return lines.join("\n")
}
