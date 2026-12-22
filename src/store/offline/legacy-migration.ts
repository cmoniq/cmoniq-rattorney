import { readdirSync } from "node:fs"
import { join } from "node:path"
import type { MessageRecord } from "../../core/model.js"
import type { CommitLedgerEntry, Store } from "../types.js"
import { pruneEmptyDirs, pruneEmptyTree, readJson, removeFile } from "./files.js"
import { listCheckoutKeys, pruneEmptyCheckoutDirs } from "./paths.js"
import type { SnapshotCache } from "./snapshot.js"

interface LegacyOutboxRecord {
  readonly db?: string
  readonly state?: string
  readonly latest?: unknown
}

function isLedgerEntry(value: unknown): value is CommitLedgerEntry {
  if (typeof value !== "object" || value === null) return false
  const entry = value as Partial<CommitLedgerEntry>
  return (
    typeof entry.repo === "string" &&
    typeof entry.sha === "string" &&
    typeof entry.tree === "string" &&
    typeof entry.approvedAt === "string"
  )
}

function isMessageRecord(value: unknown): value is MessageRecord {
  if (typeof value !== "object" || value === null) return false
  const record = value as Partial<MessageRecord>
  return typeof record.id === "string" && typeof record.session === "string" && typeof record.prompt === "string"
}

function listJsonFiles(dir: string): string[] {
  try {
    return readdirSync(dir)
      .filter((name) => name.endsWith(".json"))
      .map((name) => join(dir, name))
  } catch {
    return []
  }
}

async function importLedgerEntry(local: Store, entry: CommitLedgerEntry): Promise<void> {
  if (await local.isCommitApproved(entry.repo, entry.sha)) return
  await local.recordApprovedCommit(entry)
}

async function importLegacyOutboxDir(local: Store, outboxRoot: string, pruneRoot: string): Promise<void> {
  const approvalsDir = join(outboxRoot, "approvals")
  for (const file of listJsonFiles(approvalsDir)) {
    const raw = readJson<LegacyOutboxRecord>(file)
    if (raw?.state === "pending" && isLedgerEntry(raw.latest)) {
      await importLedgerEntry(local, raw.latest)
    }
    removeFile(file)
  }
  pruneEmptyDirs(approvalsDir, pruneRoot)

  const requestsDir = join(outboxRoot, "requests")
  for (const file of listJsonFiles(requestsDir)) {
    const raw = readJson<LegacyOutboxRecord>(file)
    if (raw?.state === "pending" && isMessageRecord(raw.latest)) {
      const existing = await local.getMessage(raw.latest.id)
      if (!existing) await local.putMessage(raw.latest)
    }
    removeFile(file)
  }
  pruneEmptyDirs(requestsDir, pruneRoot)
}

/**
 * One-time idempotent migration of pre-SplitStore cached commit ledgers and pending local
 * outbox entries (`approvals`, `requests`) from the offline cache into the local SQLite store.
 *
 * After importing, the legacy snapshot ledger rows and legacy outbox files are removed so
 * subsequent invocations become an O(1) no-op and pre-existing unpushed commits stay approved.
 */
export async function migrateLegacyLocalState(options: {
  readonly local: Store
  readonly snapshot: SnapshotCache
  readonly cacheRoot: string
  readonly snapshotDir: string
}): Promise<void> {
  const { local, snapshot, cacheRoot, snapshotDir } = options

  const ledgers = snapshot.readAllLegacyLedgers()
  if (ledgers.size > 0) {
    for (const entries of ledgers.values()) {
      for (const entry of entries) {
        if (isLedgerEntry(entry)) await importLedgerEntry(local, entry)
      }
    }
    snapshot.clearLegacyLedgers()
  }

  // Drain legacy shared outbox entries under `<snapshotDir>/outbox/{approvals,requests}`.
  const sharedOutbox = join(snapshotDir, "outbox")
  await importLegacyOutboxDir(local, sharedOutbox, sharedOutbox)

  // Drain any older per-checkout outbox entries and stale token files under `<cacheRoot>/checkouts/<key>/`.
  for (const key of listCheckoutKeys(cacheRoot)) {
    const checkoutDir = join(cacheRoot, "checkouts", key)
    await importLegacyOutboxDir(local, join(checkoutDir, "outbox"), checkoutDir)
    for (const tokenSubdir of ["approvals", "pending"]) {
      const dir = join(checkoutDir, tokenSubdir)
      for (const file of listJsonFiles(dir)) removeFile(file)
      pruneEmptyDirs(dir, checkoutDir)
    }
    pruneEmptyTree(checkoutDir)
  }
  pruneEmptyCheckoutDirs(cacheRoot)
}
