import { execFileSync } from "node:child_process"
import type { LedgerAttribution } from "../land/land-attribution.js"

/**
 * External ledger binary delegation for `rattorney land` when `RATTORNEY_LEDGER_BIN` is set
 * (used by test harnesses to isolate ledger checks from the machine store).
 */

/** Check whether `sha` is recorded in the ledger via an external binary. */
export function checkLedgerViaBin(bin: string, repoRoot: string, sha: string): string[] {
  try {
    execFileSync(bin, ["commit", "check-ledger", "--sha", sha], { cwd: repoRoot, encoding: "utf8", stdio: "pipe" })
    return []
  } catch (cause) {
    const err = cause as { stderr?: string; message?: string }
    return [(err.stderr ?? err.message ?? "not in ledger").trim()]
  }
}

/** Look up the request/session attribution for `sha` via `RATTORNEY_LEDGER_BIN`. */
export function findLedgerViaBin(bin: string, repoRoot: string, sha: string): LedgerAttribution | undefined {
  try {
    const out = execFileSync(bin, ["commit", "ledger-entry", "--sha", sha], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: "pipe",
    })
    let requestId: string | undefined
    let sessionId: string | undefined
    for (const line of out.split("\n")) {
      if (line.startsWith("request ")) requestId = line.slice("request ".length).trim()
      if (line.startsWith("session ")) sessionId = line.slice("session ".length).trim()
    }
    return requestId || sessionId ? { requestId, sessionId } : undefined
  } catch {
    return undefined
  }
}

/** Record an approved commit attribution via `RATTORNEY_LEDGER_BIN`. */
export function recordLedgerViaBin(bin: string, repoRoot: string, sha: string, attribution: LedgerAttribution): void {
  const args = ["commit", "attest", "--sha", sha]
  if (attribution.requestId) args.push("--request", attribution.requestId)
  if (attribution.sessionId) args.push("--session", attribution.sessionId)
  execFileSync(bin, args, { cwd: repoRoot, encoding: "utf8", stdio: "pipe" })
}
