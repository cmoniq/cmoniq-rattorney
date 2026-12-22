import type { WorkEngine } from "../core/work-engine.js"
import { summarizeTask } from "../core/work-summary.js"
import { boolFlag, strFlag } from "./args.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { failedRefusal, usageRefusal } from "../logging/refusal-message.js"
import { TASK_REFUSED } from "../logging/events.js"

const CLAIM_USAGE = "rattorney task claim <id> [--session <id>] [--worktree <path>] [--branch <name>] [--lease-min <n>]"
const RENEW_USAGE = "rattorney task renew <id> [--session <id>] [--lease-min <n>]"
const RELEASE_USAGE = "rattorney task release <id> [--session <id>] [--force]"

/** Handle `claim`, `renew`, and `release` under `rattorney task`; undefined for any other subcommand. */
export async function runLeaseSubcommand(
  sub: string,
  engine: WorkEngine,
  id: string | undefined,
  flags: Record<string, string | boolean>,
  session: string,
): Promise<number | undefined> {
  if (sub === "claim") {
    if (!id) {
      reportRefusal(usageRefusal("task claim", CLAIM_USAGE), TASK_REFUSED)
      return 2
    }
    const leaseMin = Number(strFlag(flags, "lease-min"))
    const res = await engine.claimTask({
      taskId: id,
      sessionId: session,
      ...(strFlag(flags, "worktree") ? { worktree: strFlag(flags, "worktree") } : {}),
      ...(strFlag(flags, "branch") ? { branch: strFlag(flags, "branch") } : {}),
      ...(Number.isFinite(leaseMin) && leaseMin > 0 ? { leaseMs: leaseMin * 60_000 } : {}),
    })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`claiming the task ${id}`, res.detail ?? "The store did not accept the claim."), TASK_REFUSED)
      return 1
    }
    printResult(JSON.stringify(summarizeTask(res.value), null, 2))
    return 0
  }

  if (sub === "renew") {
    if (!id) {
      reportRefusal(usageRefusal("task renew", RENEW_USAGE), TASK_REFUSED)
      return 2
    }
    const rawLeaseMin = strFlag(flags, "lease-min")
    let leaseMs: number | undefined
    if (rawLeaseMin !== undefined) {
      const parsed = Number(rawLeaseMin)
      if (!Number.isFinite(parsed) || parsed <= 0) {
        reportRefusal(
          failedRefusal(
            `renewing the lease of the task ${id}`,
            `--lease-min must be a positive number of minutes, but got "${rawLeaseMin}".`,
          ),
          TASK_REFUSED,
        )
        return 2
      }
      leaseMs = parsed * 60_000
    }
    const res = await engine.renewLease({
      taskId: id,
      sessionId: session,
      ...(leaseMs !== undefined ? { leaseMs } : {}),
    })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`renewing the lease of the task ${id}`, res.detail ?? "The store did not renew the lease."), TASK_REFUSED)
      return 1
    }
    printResult(JSON.stringify(summarizeTask(res.value), null, 2))
    return 0
  }

  if (sub === "release") {
    if (!id) {
      reportRefusal(usageRefusal("task release", RELEASE_USAGE), TASK_REFUSED)
      return 2
    }
    const res = await engine.releaseTask({
      taskId: id,
      sessionId: session,
      force: boolFlag(flags, "force"),
    })
    if (!res.ok || !res.value) {
      reportRefusal(failedRefusal(`releasing the task ${id}`, res.detail ?? "The store did not release the claim."), TASK_REFUSED)
      return 1
    }
    printResult(JSON.stringify(summarizeTask(res.value), null, 2))
    return 0
  }

  return undefined
}
