#!/usr/bin/env node
/**
 * One-off migration: rewrite stored tasks with legacy terminal statuses (`"closed"` ->
 * `"resolved"` or `"superseded"` when `resolution === "superseded"`; `"wont-do"` -> `"declined"`).
 *
 * Dry-run by default: pass `--apply` to write changes to the configured store.
 *
 * Usage:
 *   node scripts/migrate_closed_task_status.mjs [--apply] [--sqlite <path>]
 */
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(SCRIPT_DIR, "..")
const DIST_ROOT = join(PROJECT_ROOT, "dist", "src")

// connection: outside — the build of rattorney itself
const { loadConfig } = await import(pathToFileURL(join(DIST_ROOT, "charter", "manager.js")).href)
// connection: outside — the build of rattorney itself
const { createStoreFromConfig } = await import(
  pathToFileURL(join(DIST_ROOT, "store", "factory.js")).href
)
// connection: outside — the build of rattorney itself
const { SqliteStore } = await import(
  pathToFileURL(join(DIST_ROOT, "store", "sqlite", "sqlite-store.js")).href
)

const LEGACY_TERMINAL_STATUSES = new Set(["closed", "wont-do"])

function parseArgs(argv) {
  let apply = false
  let sqlitePath
  let help = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === "--apply") apply = true
    else if (arg === "--dry-run") apply = false
    else if (arg === "--help" || arg === "-h") help = true
    else if (arg === "--sqlite") {
      sqlitePath = argv[++i]
      if (!sqlitePath) throw new Error("--sqlite requires a file path.")
    } else if (arg.startsWith("--sqlite=")) {
      sqlitePath = arg.slice("--sqlite=".length)
      if (!sqlitePath) throw new Error("--sqlite requires a file path.")
    } else {
      throw new Error(`Unknown argument: ${arg}. Pass --apply, --dry-run, --sqlite <path>, or --help.`)
    }
  }
  return { apply, sqlitePath, help }
}

function targetStatusFor(task) {
  if (task.status === "wont-do") return "declined"
  return task.resolution === "superseded" ? "superseded" : "resolved"
}

export async function migrateClosedTasks(store, options = {}) {
  const apply = options.apply === true
  const docs = await store.listTasks()
  const planned = []
  for (const doc of docs) {
    if (!LEGACY_TERMINAL_STATUSES.has(doc.value.status)) continue
    const nextStatus = targetStatusFor(doc.value)
    const nextResolution =
      doc.value.status === "wont-do"
        ? "declined"
        : doc.value.resolution ?? (nextStatus === "resolved" ? "completed" : nextStatus)
    planned.push({ id: doc.value.id, from: doc.value.status, to: nextStatus, resolution: nextResolution })
    if (apply) {
      const updated = {
        ...doc.value,
        status: nextStatus,
        resolution: nextResolution,
      }
      await store.putTaskIfMatch(updated, doc.rev)
    }
  }
  return { total: docs.length, migrated: planned, applied: apply }
}

async function main() {
  const { apply, sqlitePath, help } = parseArgs(process.argv.slice(2))
  if (help) {
    process.stdout.write("Usage: node scripts/migrate_closed_task_status.mjs [--apply] [--sqlite <path>]\n")
    process.exit(0)
  }
  const store = sqlitePath
    ? new SqliteStore({ path: resolve(sqlitePath) })
    : createStoreFromConfig(loadConfig())
  const result = await migrateClosedTasks(store, { apply })
  const mode = result.applied ? "APPLIED" : "DRY-RUN"
  process.stdout.write(
    `[${mode}] Inspected ${result.total} task(s); ${result.migrated.length} legacy terminal task(s) ${result.applied ? "migrated" : "to migrate"}.\n`,
  )
  for (const item of result.migrated) {
    process.stdout.write(`  - ${item.id}: ${item.from} -> ${item.to} (resolution=${item.resolution ?? "none"})\n`)
  }
  if (!result.applied && result.migrated.length > 0) {
    process.stdout.write("Re-run with --apply to persist these changes.\n")
  }
}

const isDirectRun =
  process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)

if (isDirectRun) {
  main().catch((err) => {
    console.error(`Migration failed: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  })
}
