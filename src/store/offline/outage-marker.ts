import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import type { StoreHealth, StoreUnavailableError } from "../types.js"

/** How long a client keeps answering from the cache before probing the remote server again. */
export const OUTAGE_RETRY_MS = 30_000
/** Maximum wait for the follow-up health check that confirms a failed call is a real outage. */
export const HEALTH_CONFIRM_TIMEOUT_MS = 2_000

/** Why an outage was declared: the failing operation and the failure reason. */
export interface OutageCause {
  /** The store operation whose failure triggered the outage confirmation (e.g. `listAllMessages`). */
  readonly operation: string
  /** Concise description of why the operation failed (e.g. `timeout after 5000 ms`, `HTTP 503: ...`). */
  readonly reason: string
}

/** Build an `OutageCause` from a `StoreUnavailableError`, falling back when fields are absent. */
export function outageCauseFromError(
  err: StoreUnavailableError,
  fallbackOperation = "unknown",
): OutageCause {
  return {
    operation: err.operation?.trim() || fallbackOperation,
    reason: err.reason?.trim() || err.message,
  }
}

/** What a client hears of an outage of the remote server: its start, and its end. */
export interface OutageListener {
  /** The remote server stopped answering; `since` is the time the outage was first seen. */
  started(since: string, cause: OutageCause): void
  /** The remote server answers again after the outage that began at `since`. */
  ended(since: string): void
}

/**
 * The outage of the remote server, marked by one file in the cache.
 *
 * Every run of every client (the CLI, the plugin, the service) shares the file, so an
 * outage is told once when it begins and once when it ends - not by every run that meets
 * it, which would make every archive of a long outage a `_WARN` archive.
 */
export class OutageMarker {
  constructor(
    private readonly file: string,
    private readonly now: () => Date,
  ) {}

  /** Mark the outage; the time it began for the run that marked it first, else undefined. */
  begin(): string | undefined {
    const since = this.now().toISOString()
    try {
      mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 })
      // The exclusive flag makes the first run the only one that tells the outage.
      writeFileSync(this.file, since, { flag: "wx", mode: 0o600 })
      return since
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return undefined
      throw err
    }
  }

  /** Whether an outage is marked: no run has heard the remote server since a run marked it. */
  isMarked(): boolean {
    return existsSync(this.file)
  }

  /** When the current marked outage began (ISO-8601), or undefined if no outage is marked. */
  readSince(): string | undefined {
    try {
      const value = readFileSync(this.file, "utf8").trim()
      return value.length > 0 ? value : undefined
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw err
    }
  }

  /** End the outage; the time it began when one was marked, else undefined. */
  end(): string | undefined {
    let since: string
    try {
      since = readFileSync(this.file, "utf8").trim()
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined
      throw err
    }
    rmSync(this.file, { force: true })
    return since
  }
}

/**
 * Coordinates the per-process offline latch, the machine-wide outage marker, and the
 * follow-up health confirmation so one slow or transiently failing call never declares
 * the entire workstation offline.
 */
export class OutageGate {
  private offlineUntil = 0
  private readonly marker: OutageMarker

  constructor(
    markerFile: string,
    private readonly now: () => Date,
    private readonly listener?: OutageListener,
  ) {
    this.marker = new OutageMarker(markerFile, () => this.now())
  }

  /** Whether this client is latched offline while the shared outage marker is still set. */
  get degraded(): boolean {
    return this.now().getTime() < this.offlineUntil && this.marker.isMarked()
  }

  /** ISO-8601 start timestamp of the active outage while degraded, else undefined. */
  get offlineSince(): string | undefined {
    return this.degraded ? this.marker.readSince() : undefined
  }

  /** Clear both the local latch and the shared outage marker after any board call answers. */
  recordAnswered(): void {
    this.offlineUntil = 0
    const since = this.marker.end()
    if (since !== undefined) this.listener?.ended(since)
  }

  /** Release this client's local offline latch without touching the shared marker. */
  releaseLatch(): void {
    this.offlineUntil = 0
  }

  /** Latch this client offline and write the shared outage marker for a confirmed outage. */
  markOffline(cause: OutageCause): void {
    this.offlineUntil = this.now().getTime() + OUTAGE_RETRY_MS
    const since = this.marker.begin()
    if (since !== undefined) this.listener?.started(since, cause)
  }

  /**
   * Probe the remote server's health before declaring an outage.
   *
   * When health answers ok, the single failed call does not trip the machine-wide outage
   * marker or latch this client offline. Only when health also fails is the outage marked.
   */
  async confirmFailure(
    probeHealth: (timeoutMs: number) => Promise<StoreHealth>,
    cause: OutageCause,
  ): Promise<boolean> {
    const probe = await probeHealth(HEALTH_CONFIRM_TIMEOUT_MS)
    if (probe.ok) {
      this.recordAnswered()
      return false
    }
    this.markOffline(cause)
    return true
  }

  /**
   * Run a health probe with one confirmation retry on failure.
   *
   * Returns the healthy response when the remote server answers on either attempt (clearing any
   * stale outage marker), or `undefined` when degraded or both probes fail.
   */
  async checkHealth(
    probeHealth: (timeoutMs?: number) => Promise<StoreHealth>,
  ): Promise<StoreHealth | undefined> {
    if (this.degraded) return undefined
    const first = await probeHealth()
    if (first.ok) {
      this.recordAnswered()
      return first
    }
    const confirm = await probeHealth(HEALTH_CONFIRM_TIMEOUT_MS)
    if (confirm.ok) {
      this.recordAnswered()
      return confirm
    }
    this.markOffline({
      operation: "health",
      reason: first.detail?.trim() || confirm.detail?.trim() || "health check failed",
    })
    return undefined
  }
}
