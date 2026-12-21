import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"

/** What a client hears of an outage of the board: its start, and its end. */
export interface OutageListener {
  /** The board stopped answering; `since` is the time the outage was first seen. */
  started(since: string): void
  /** The board answers again after the outage that began at `since`. */
  ended(since: string): void
}

/**
 * The outage of the board, marked by one file in the cache.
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

  /** Whether an outage is marked: no run has heard the board since a run marked it. */
  isMarked(): boolean {
    return existsSync(this.file)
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
