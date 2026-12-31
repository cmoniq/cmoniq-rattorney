import { readCliHandoffFlags } from "../adapters/task-handoff-argument.js"
import { openHoldsForTask } from "../core/request-holds.js"
import type { WorkEngine } from "../core/work-engine.js"
import type { TaskStatus } from "../core/work-model.js"
import { summarizeTask } from "../core/work-summary.js"
import type { Store } from "../store/types.js"
import { boolFlag, strFlag } from "./args.js"
import { reportInputRefusals } from "../logging/input-refusal.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { failedRefusal, refusalMessage, unknownValueRefusal, usageRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"
import { inferClaimWorktree } from "../worktree/claimed-worktrees.js"

const CLAIM_USAGE =
  "rattorney task claim <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>] [--ignore-handoff] [--parallel]"
const RENEW_USAGE = "rattorney task renew <id> [--session <id>] [--lease-min <n>]"
const RELEASE_USAGE =
  'rattorney task release <id> [--session <id>] [--force] [--handoff-to agent|human --handoff-summary "<text>" [--handoff-host <name>] [--handoff-after <ts>] [--note "<md>"] [--status open|backlog|blocked]]'
const RELEASE_TARGET_STATUSES: readonly ("open" | "backlog" | "blocked")[] = ["open", "backlog", "blocked"]

/**
 * The length of a lease in minutes, read from the `--lease-min` flag.
 *
 * A flag that carries no usable number is a refusal, not a fallback: a caller that meant
 * 90 minutes and wrote a typo would otherwise get the default lease and learn about it
 * only when the lease runs out. The flag that is not given at all is no number either -
 * the claim and the renewal then take the length they know themselves.
 */
function readLeaseMinutes(
  flags: Record<string, string | boolean>,
): { minutes?: number; error?: string } {
  const raw = flags["lease-min"]
  if (raw === undefined) return {}
  if (typeof raw !== "string") {
    return { error: "--lease-min needs a number of minutes." }
  }
  const minutes = Number(raw)
  if (!Number.isFinite(minutes) || minutes <= 0) {
    return { error: `--lease-min must be a positive number of minutes, but got "${raw}".` }
  }
  return { minutes }
}

function reportMissingLeaseSession(sub: "claim" | "renew" | "release", id: string, instruction?: string): number {
  const wayOut =
    sub === "release"
      ? `  rattorney task release ${id} --session <session-id>  (or --force)`
      : `  rattorney task ${sub} ${id} --session <session-id>`
  reportRefusal(
    refusalMessage({
      verdict: `REFUSED: rattorney task ${sub} cannot determine the session id.`,
      cause: instruction ?? "No --session flag, agent session environment variable, or session/<slug> worktree branch matched.",
      wayOut,
    }),
    TASK_REFUSED,
  )
  return 2
}

/** Handle `claim`, `renew`, and `release` under `rattorney task`; undefined for any other subcommand. */
export async function runLeaseSubcommand(
  sub: string,
  engine: WorkEngine,
  store: Store,
  id: string | undefined,
  flags: Record<string, string | boolean>,
  session: string | undefined,
  sessionInstruction?: string,
): Promise<number | undefined> {
  if (sub === "claim") {
    if (!id) {
      reportRefusal(usageRefusal("task claim", CLAIM_USAGE), TASK_REFUSED)
      return 2
    }
    if (!session) return reportMissingLeaseSession("claim", id, sessionInstruction)
    const lease = readLeaseMinutes(flags)
    if (lease.error) {
      reportRefusal(failedRefusal(`claiming the task ${id}`, lease.error), TASK_REFUSED)
      return 2
    }
    const explicitWorktree = strFlag(flags, "worktree")
    const explicitBranch = strFlag(flags, "branch")
    const inferred = !explicitWorktree || !explicitBranch ? inferClaimWorktree(session) : {}
    const worktree = explicitWorktree ?? inferred.worktree
    const branch = explicitBranch ?? inferred.branch
    const res = await engine.claimTask({
      taskId: id,
      sessionId: session,
      ...(worktree ? { worktree } : {}),
      ...(branch ? { branch } : {}),
      ...(lease.minutes !== undefined ? { leaseMs: lease.minutes * 60_000 } : {}),
      ...(boolFlag(flags, "ignore-handoff") ? { ignoreHandoff: true } : {}),
      ...(boolFlag(flags, "parallel") ? { parallel: true } : {}),
      origin: "cli",
    })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`claiming the task ${id}`, res.detail ?? "The store did not accept the claim."), TASK_REFUSED)
      return 1
    }
    const notice = res.parallelNotice ? { parallelNotice: res.parallelNotice } : {}
    const openHolds = await openHoldsForTask(store, res.value)
    printResult(JSON.stringify({ ...notice, ...summarizeTask(res.value), ...(openHolds.length > 0 ? { openHolds } : {}) }, null, 2))
    return 0
  }

  if (sub === "renew") {
    if (!id) {
      reportRefusal(usageRefusal("task renew", RENEW_USAGE), TASK_REFUSED)
      return 2
    }
    if (!session) return reportMissingLeaseSession("renew", id, sessionInstruction)
    const lease = readLeaseMinutes(flags)
    if (lease.error) {
      reportRefusal(failedRefusal(`renewing the lease of the task ${id}`, lease.error), TASK_REFUSED)
      return 2
    }
    const res = await engine.renewLease({
      taskId: id,
      sessionId: session,
      ...(lease.minutes !== undefined ? { leaseMs: lease.minutes * 60_000 } : {}),
    })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`renewing the lease of the task ${id}`, res.detail ?? "The store did not renew the lease."), TASK_REFUSED)
      return 1
    }
    const openHolds = await openHoldsForTask(store, res.value)
    printResult(JSON.stringify({ ...summarizeTask(res.value), ...(openHolds.length > 0 ? { openHolds } : {}) }, null, 2))
    return 0
  }

  if (sub === "release") {
    if (!id) {
      reportRefusal(usageRefusal("task release", RELEASE_USAGE), TASK_REFUSED)
      return 2
    }
    const force = boolFlag(flags, "force")
    if (!session && !force) return reportMissingLeaseSession("release", id, sessionInstruction)
    const handoffFlag = readCliHandoffFlags(flags)
    if (handoffFlag.provided && !handoffFlag.ok) {
      if (handoffFlag.violations?.length) reportInputRefusals(handoffFlag.violations)
      reportRefusal(handoffFlag.error, TASK_REFUSED)
      return 2
    }
    let note: string | undefined
    if (flags.note !== undefined) {
      const rawNote = strFlag(flags, "note")
      if (rawNote === undefined || rawNote.trim().length === 0) {
        reportRefusal(
          refusalMessage({
            verdict: "REFUSED: --note requires a non-empty string.",
            cause: 'Pass Markdown context with --note "<md>" or omit --note.',
          }),
          TASK_REFUSED,
        )
        return 2
      }
      note = rawNote
    }
    let status: TaskStatus | undefined
    if (flags.status !== undefined) {
      const rawStatus = strFlag(flags, "status")?.trim() ?? ""
      if (!(RELEASE_TARGET_STATUSES as readonly string[]).includes(rawStatus)) {
        reportRefusal(
          unknownValueRefusal("release target status", rawStatus || "(empty)", [...RELEASE_TARGET_STATUSES]),
          TASK_REFUSED,
        )
        return 2
      }
      status = rawStatus as TaskStatus
    }
    const res = await engine.releaseTask({
      taskId: id,
      sessionId: session ?? "cli",
      force,
      ...(handoffFlag.provided && handoffFlag.ok && handoffFlag.value !== null
        ? { handoff: handoffFlag.value }
        : {}),
      ...(note !== undefined ? { note } : {}),
      ...(status !== undefined ? { status } : {}),
    })
    if (res.violations?.length) reportInputRefusals(res.violations)
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`releasing the task ${id}`, res.detail ?? "The store did not release the claim."), TASK_REFUSED)
      return 1
    }
    const openHolds = await openHoldsForTask(store, res.value)
    printResult(
      JSON.stringify(
        {
          ...summarizeTask(res.value),
          ...(openHolds.length > 0 ? { openHolds } : {}),
          ...(res.concludedStaleRequests?.length ? { concludedStaleRequests: res.concludedStaleRequests } : {}),
          ...(res.openLinkedRequests?.length ? { openLinkedRequests: res.openLinkedRequests } : {}),
        },
        null,
        2,
      ),
    )
    return 0
  }

  return undefined
}
