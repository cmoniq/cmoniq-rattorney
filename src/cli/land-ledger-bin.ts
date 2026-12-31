import { spawnSyncCommand } from "@cmoniq/cmoniq-config"
import type { LedgerAttribution } from "../land/land-attribution.js"

/**
 * External ledger binary delegation for `rattorney land` when `RATTORNEY_LEDGER_BIN` is set
 * (used by test harnesses to isolate ledger checks from the machine store).
 */

function execLedgerBin(bin: string, args: readonly string[], repoRoot: string): string {
  // connection: outside — the ledger program that RATTORNEY_LEDGER_BIN names
  const result = spawnSyncCommand(bin, args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: "pipe",
  })
  if (result.error) throw result.error
  if (result.status !== 0) {
    const err = new Error((result.stderr || `exit ${result.status ?? result.signal}`).trim()) as Error & {
      stderr?: string
    }
    err.stderr = result.stderr
    throw err
  }
  return result.stdout ?? ""
}

/** Check whether `sha` is recorded in the ledger via an external binary. */
export function checkLedgerViaBin(bin: string, repoRoot: string, sha: string): string[] {
  try {
    execLedgerBin(bin, ["commit", "check-ledger", "--sha", sha], repoRoot)
    return []
  } catch (cause) {
    const err = cause as { stderr?: string; message?: string }
    return [(err.stderr ?? err.message ?? "not in ledger").trim()]
  }
}

/** Look up the request/session attribution for `sha` via `RATTORNEY_LEDGER_BIN`. */
export function findLedgerViaBin(bin: string, repoRoot: string, sha: string): LedgerAttribution | undefined {
  try {
    const out = execLedgerBin(bin, ["commit", "ledger-entry", "--sha", sha], repoRoot)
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
  execLedgerBin(bin, args, repoRoot)
}
