import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { MessageRecord } from "../../core/model.js"
import { readJson } from "./files.js"
import type { OutboxEntry } from "./outbox.js"
import { listCheckoutKeys } from "./paths.js"

/** The offline checkout locker that holds a session's or request's pending record. */
export interface LocatedCheckout {
  readonly checkoutKey: string
  readonly repo?: string
}

/**
 * Locate the checkout locker holding the newest pending request record for `sessionId`.
 *
 * A global stdio MCP server (for example Antigravity Desktop) may be spawned with a process
 * cwd outside any workspace while IDE hooks write into the workspace's checkout locker.
 * Matching outbox filenames by the encoded session suffix avoids reading unrelated records.
 */
export function locateSessionCheckout(cacheRoot: string, sessionId: string): LocatedCheckout | undefined {
  if (!sessionId) return undefined
  const suffix = `%3A${encodeURIComponent(sessionId)}.json`
  let best: { checkoutKey: string; repo?: string; order: string } | undefined

  for (const checkoutKey of listCheckoutKeys(cacheRoot)) {
    const reqDir = join(cacheRoot, "checkouts", checkoutKey, "outbox", "requests")
    let files: string[]
    try {
      files = readdirSync(reqDir)
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith(suffix)) continue
      const entry = readJson<OutboxEntry>(join(reqDir, file))
      if (!entry || entry.db !== "requests" || entry.state !== "pending") continue
      const record = entry.latest as MessageRecord | undefined
      if (record?.session !== sessionId) continue
      const order = record.stamp || entry.updatedAt || entry.recordId
      if (!best || order > best.order) {
        best = {
          checkoutKey,
          ...(typeof record.repo === "string" && record.repo ? { repo: record.repo } : {}),
          order,
        }
      }
    }
  }

  return best ? { checkoutKey: best.checkoutKey, ...(best.repo ? { repo: best.repo } : {}) } : undefined
}

/**
 * Locate the checkout locker holding a pending message record that contains `requestId`.
 *
 * Request ids carry the message timestamp (`<stamp>_r<n>`), so matching the encoded filename
 * prefix avoids scanning unrelated records in the common case.
 */
export function locateRequestCheckout(cacheRoot: string, requestId: string): LocatedCheckout | undefined {
  if (!requestId) return undefined
  const stamp = requestId.replace(/_r\d+$/, "")
  const prefix = stamp !== requestId ? `msg%3A${encodeURIComponent(stamp)}%3A` : undefined

  for (const checkoutKey of listCheckoutKeys(cacheRoot)) {
    const reqDir = join(cacheRoot, "checkouts", checkoutKey, "outbox", "requests")
    let files: string[]
    try {
      files = readdirSync(reqDir)
    } catch {
      continue
    }
    for (const file of files) {
      if (!file.endsWith(".json")) continue
      if (prefix && !file.startsWith(prefix)) continue
      const entry = readJson<OutboxEntry>(join(reqDir, file))
      if (!entry || entry.db !== "requests" || entry.state !== "pending") continue
      const record = entry.latest as MessageRecord | undefined
      if (!record?.requests?.some((request) => request.id === requestId)) continue
      return {
        checkoutKey,
        ...(typeof record.repo === "string" && record.repo ? { repo: record.repo } : {}),
      }
    }
  }

  return undefined
}
