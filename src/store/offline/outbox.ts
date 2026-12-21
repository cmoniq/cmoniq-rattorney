import { readdirSync } from "node:fs"
import { dirname, join } from "node:path"
import { ensureDir, pruneEmptyDirs, pruneEmptyTree, readJson, removeFile, writeJsonAtomic } from "./files.js"

/** The databases the outbox holds writes for. */
export type OfflineDb = "requests" | "approvals" | "tasks" | "incidents" | "memories"

/** Every database the outbox can hold, in deterministic scan order. */
const ALL_OFFLINE_DBS: readonly OfflineDb[] = ["requests", "approvals", "tasks", "incidents", "memories"]

/**
 * Databases shared across all checkouts of one service on this workstation.
 *
 * Every document outbox (`requests`, `approvals` ledger entries, `tasks`, `incidents`, and
 * `memories`) is uniquely keyed by session/record/commit id rather than by worktree path.
 * Sharing them across checkouts of the same service eliminates cross-worktree split-brain
 * ("No request of this session is on record") and eliminates outbox migration when a session
 * moves between primary checkout and linked worktree, while legacy `checkouts/<key>/outbox/`
 * entries continue to be read and drained automatically.
 */
export const SHARED_OUTBOX_DBS = new Set<OfflineDb>([
  "requests",
  "approvals",
  "tasks",
  "incidents",
  "memories",
])

/** The state of a queued write. */
export type OutboxState = "pending" | "parked" | "applied" | "rejected"

/** What kind of write the entry carries - the replay needs it to pick the guarded write. */
export type OutboxOp = "put" | "put-if-match" | "put-memory" | "ledger"

/**
 * A refused write, kept until a developer decides what happens to it.
 *
 * The park is the promise of the offline mode: the write that the board refused is not
 * lost and not applied - it waits with both versions, so the decision can be made with the
 * facts in hand.
 */
export interface ParkedConflict {
  /** The document the write wanted to change. */
  recordId: string
  db: OfflineDb
  /** The revision the write was based on ("new" for a record that did not exist). */
  base: string
  /** The revision the board holds now. */
  boardRev?: string
  /** The board's version of the document. */
  boardValue?: unknown
  /** The version that was refused. */
  refusedValue: unknown
  /** Why the write was parked. */
  reason: string
  /** When the conflict was recorded. */
  at: string
  /** The session that ran into the conflict. */
  session: string
}

/** One queued write. */
export interface OutboxEntry {
  db: OfflineDb
  recordId: string
  op: OutboxOp
  /** The board revision the write started from; "new" when the record does not exist yet. */
  base: string
  /** The record as it stands now. */
  latest: unknown
  /** The version that is on its way to the board - a change during a sync is not lost. */
  sent?: unknown
  state: OutboxState
  /** Why the entry is parked or rejected. */
  reason?: string
  /** The creation order - the replay follows it. */
  seq: number
  createdAt: string
  updatedAt: string
  /** The entry that has to land first (the conclusion before the ledger entry). */
  dependsOn?: string
  /** The conflict, when the board refused the write. */
  conflict?: ParkedConflict
}

/**
 * The key of an entry - the database and the document it belongs to.
 *
 * The document is encoded: an id may carry a slash or a colon, and the key travels through
 * the command line of the conflict resolution.
 */
export function outboxKey(db: OfflineDb, recordId: string): string {
  return `${db}/${encodeURIComponent(recordId)}`
}

/**
 * The durable half of the offline cache: the writes that are not on the board yet.
 *
 * One file per record (offline-mode.md §10.7): a record that is written twice while the
 * board is down keeps one entry with the latest content, and the file is written with an
 * atomic rename, so a crash leaves either the old entry or the new one.
 */
export class Outbox {
  constructor(
    private readonly dir: string,
    private readonly sharedDir?: string,
  ) {}

  private isShared(db: OfflineDb): boolean {
    return Boolean(this.sharedDir) && SHARED_OUTBOX_DBS.has(db)
  }

  private dbDir(db: OfflineDb): string {
    return join(this.isShared(db) ? this.sharedDir! : this.dir, db)
  }

  private legacyDbDir(db: OfflineDb): string | undefined {
    return this.isShared(db) ? join(this.dir, db) : undefined
  }

  private file(db: OfflineDb, recordId: string): string {
    return join(this.dbDir(db), `${encodeURIComponent(recordId)}.json`)
  }

  private legacyFile(db: OfflineDb, recordId: string): string | undefined {
    const legacy = this.legacyDbDir(db)
    return legacy ? join(legacy, `${encodeURIComponent(recordId)}.json`) : undefined
  }

  /** The shared outbox directory if this outbox separates workstation-shared DBs. */
  get sharedRoot(): string | undefined {
    return this.sharedDir
  }

  /**
   * Every entry of the outbox, in the order the replay follows.
   *
   * Callers that only need a subset of databases pass `dbs` so unrelated outbox folders are
   * never opened; multi-checkout scans pass `skipShared` after reading the shared outbox once.
   */
  list(options?: { dbs?: readonly OfflineDb[]; skipShared?: boolean }): OutboxEntry[] {
    const byKey = new Map<string, OutboxEntry>()
    const readDir = (dir: string, db: OfflineDb) => {
      let files: string[]
      try {
        files = readdirSync(dir)
      } catch {
        return
      }
      for (const file of files) {
        if (!file.endsWith(".json")) continue
        const entry = readJson<OutboxEntry>(join(dir, file))
        if (!entry) continue
        const key = `${db}/${entry.recordId}`
        if (!byKey.has(key)) byKey.set(key, entry)
      }
    }
    const dbs = options?.dbs ?? ALL_OFFLINE_DBS
    const skipShared = options?.skipShared === true
    for (const db of dbs) {
      if (!(skipShared && this.isShared(db))) {
        readDir(this.dbDir(db), db)
      }
      const legacy = this.legacyDbDir(db)
      if (legacy) readDir(legacy, db)
    }
    return [...byKey.values()].sort((a, b) => a.seq - b.seq)
  }

  /** One entry - the queued write of one record. */
  get(db: OfflineDb, recordId: string): OutboxEntry | undefined {
    const primary = readJson<OutboxEntry>(this.file(db, recordId))
    if (primary) return primary
    const legacy = this.legacyFile(db, recordId)
    return legacy ? readJson<OutboxEntry>(legacy) : undefined
  }

  /** Write one entry. */
  put(entry: OutboxEntry): void {
    ensureDir(this.dbDir(entry.db))
    writeJsonAtomic(this.file(entry.db, entry.recordId), entry)
    const legacy = this.legacyFile(entry.db, entry.recordId)
    if (legacy) removeFile(legacy)
  }

  /** Remove one entry - the board holds the record now, or the write was dropped. */
  remove(db: OfflineDb, recordId: string): void {
    removeFile(this.file(db, recordId))
    if (this.isShared(db)) {
      pruneEmptyDirs(this.dbDir(db), this.sharedDir!)
    } else {
      pruneEmptyTree(dirname(this.dir))
    }
    const legacy = this.legacyFile(db, recordId)
    if (legacy) {
      removeFile(legacy)
      pruneEmptyTree(dirname(this.dir))
    }
  }

  /** The parked conflicts of the outbox - the writes that wait for a decision. */
  parked(): OutboxEntry[] {
    return this.list().filter((entry) => entry.state === "parked")
  }

  /**
   * The next number of the creation order.
   *
   * Stored in the shared outbox directory when available so creation order stays monotonic
   * across both shared work-item databases and per-checkout databases.
   */
  nextSeq(): number {
    const seqDir = this.sharedDir ?? this.dir
    ensureDir(seqDir)
    const file = join(seqDir, "seq.json")
    const current = readJson<{ next: number }>(file)?.next ?? 1
    writeJsonAtomic(file, { next: current + 1 })
    return current
  }
}

/**
 * Collect unique outbox entries across multiple checkout caches without duplicating
 * workstation-shared databases (`tasks`, `incidents`, `memories`).
 *
 * Each shared outbox directory is read at most once across the scan instead of once per
 * checkout, and callers may pass `dbs` to skip unrelated outbox directories altogether.
 */
export function collectUniqueOutboxItems<TCache extends { layout: { checkoutDir: string }; outbox: Outbox }>(
  caches: readonly TCache[],
  predicate?: (entry: OutboxEntry) => boolean,
  dbs?: readonly OfflineDb[],
): Array<{ cache: TCache; entry: OutboxEntry }> {
  const seen = new Set<string>()
  const visitedShared = new Set<string>()
  const items: Array<{ cache: TCache; entry: OutboxEntry }> = []
  for (const cache of caches) {
    const sharedRoot = cache.outbox.sharedRoot
    const skipShared = Boolean(sharedRoot && visitedShared.has(sharedRoot))
    if (sharedRoot) visitedShared.add(sharedRoot)
    for (const entry of cache.outbox.list({ dbs, skipShared })) {
      if (predicate && !predicate(entry)) continue
      const scope = SHARED_OUTBOX_DBS.has(entry.db) ? "shared" : cache.layout.checkoutDir
      const key = `${scope}:${entry.db}:${entry.recordId}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({ cache, entry })
    }
  }
  return items
}
