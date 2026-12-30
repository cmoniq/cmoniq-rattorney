import assert from "node:assert/strict"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { EffectiveTaskStatus, TaskHoldReason } from "../src/core/task-classification.js"
import type { TaskStatus } from "../src/core/work-model.js"
import type { TaskOverviewItem } from "../src/ui/task-overview-model.js"

interface ChainGraphModule {
  computeDependencyStages(tasks: readonly TaskOverviewItem[]): {
    readonly stages: readonly (readonly TaskOverviewItem[])[]
    readonly hasInternalEdges: boolean
  }
  buildChainGroups(tasks: readonly TaskOverviewItem[]): Array<{
    readonly key: string
    readonly name: string
    readonly isNamed: boolean
    readonly specialKind?: string
    readonly tasks: readonly TaskOverviewItem[]
    readonly activeCount: number
    readonly resolvedCount: number
    readonly blockedCount: number
  }>
  matchesChainFilter(group: { activeCount: number; blockedCount: number; specialKind?: string }, mode: string): boolean
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

async function loadChainGraph(): Promise<ChainGraphModule> {
  const url = pathToFileURL(join(PACKAGE_ROOT, "dist", "page", "chain-graph.js")).href
  return (await import(url)) as ChainGraphModule
}

function deriveFixtureEffectiveStatus(
  status: TaskStatus,
  unresolvedBlockersCount: number,
): { readonly effectiveStatus: EffectiveTaskStatus; readonly holdReasons: readonly TaskHoldReason[] } {
  if (status === "resolved" || status === "declined" || status === "dropped" || status === "superseded") {
    return { effectiveStatus: "closed", holdReasons: [] }
  }
  if (status === "blocked") return { effectiveStatus: "blocked", holdReasons: ["manual-block"] }
  if (status === "ongoing") return { effectiveStatus: "ongoing", holdReasons: [] }
  if (status === "backlog") return { effectiveStatus: "backlog", holdReasons: [] }
  if (unresolvedBlockersCount > 0) return { effectiveStatus: "waiting", holdReasons: ["predecessors"] }
  return { effectiveStatus: "open", holdReasons: [] }
}

function makeItem(overrides: Partial<TaskOverviewItem> & { id: string; shortId: string; title: string }): TaskOverviewItem {
  const status: TaskStatus = overrides.status ?? "open"
  const unresolvedBlockersCount = overrides.unresolvedBlockersCount ?? 0
  const derived = deriveFixtureEffectiveStatus(status, unresolvedBlockersCount)
  return {
    status,
    effectiveStatus: derived.effectiveStatus,
    holdReasons: derived.holdReasons,
    project: "rattorney",
    tags: [],
    blockedBy: [],
    unresolvedBlockersCount,
    deadlockedBlockersCount: 0,
    blockedPredecessorsCount: 0,
    blocksCount: 0,
    claimActive: false,
    leaseExpired: status === "ongoing" && overrides.claimActive !== true,
    verificationSummary: { total: 0, passed: 0, failed: 0, skipped: 0, pending: 0 },
    notesCount: 0,
    commitsCount: 0,
    requirementsCount: 0,
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T02:00:00.000Z",
    isReady: status === "open" && unresolvedBlockersCount === 0,
    isAuditPlan: false,
    ...overrides,
  }
}

describe("rattorney UI task chains graph and stage layout", () => {
  it("partitions a multi-step chain into topological dependency stages", async () => {
    const { computeDependencyStages } = await loadChainGraph()
    const a = makeItem({ id: "task:a", shortId: "t-aaaaaa", title: "Step A", status: "resolved", isReady: false, chain: "rollout" })
    const b1 = makeItem({ id: "task:b1", shortId: "t-b11111", title: "Step B1", blockedBy: ["task:a"], chain: "rollout" })
    const b2 = makeItem({ id: "task:b2", shortId: "t-b22222", title: "Step B2", blockedBy: ["task:a"], chain: "rollout" })
    const c = makeItem({
      id: "task:c",
      shortId: "t-cccccc",
      title: "Step C",
      blockedBy: ["task:b1", "task:b2"],
      unresolvedBlockersCount: 2,
      isReady: false,
      chain: "rollout",
    })

    const { stages, hasInternalEdges } = computeDependencyStages([c, b2, a, b1])
    assert.equal(hasInternalEdges, true)
    assert.equal(stages.length, 3)
    assert.deepEqual(stages[0]?.map((t) => t.id), ["task:a"])
    assert.deepEqual(stages[1]?.map((t) => t.id).sort(), ["task:b1", "task:b2"])
    assert.deepEqual(stages[2]?.map((t) => t.id), ["task:c"])
  })

  it("handles cyclic blockedBy references safely without dropping tasks", async () => {
    const { computeDependencyStages } = await loadChainGraph()
    const x = makeItem({ id: "task:x", shortId: "t-xxxxxx", title: "Cycle X", blockedBy: ["task:y"], unresolvedBlockersCount: 1, isReady: false })
    const y = makeItem({ id: "task:y", shortId: "t-yyyyyy", title: "Cycle Y", blockedBy: ["task:x"], unresolvedBlockersCount: 1, isReady: false })

    const { stages, hasInternalEdges } = computeDependencyStages([x, y])
    assert.equal(hasInternalEdges, true)
    assert.equal(stages.flat().length, 2)
  })

  it("groups named chains and multi-task unnamed dependency clusters while omitting isolated tasks", async () => {
    const { buildChainGroups, matchesChainFilter } = await loadChainGraph()
    const namedDone = makeItem({ id: "task:d1", shortId: "t-d11111", title: "Done step", status: "resolved", isReady: false, chain: "finished-chain" })
    const namedActive1 = makeItem({ id: "task:n1", shortId: "t-n11111", title: "Active root", status: "ongoing", isReady: false, chain: "active-chain" })
    const namedActive2 = makeItem({
      id: "task:n2",
      shortId: "t-n22222",
      title: "Active child",
      blockedBy: ["task:n1"],
      unresolvedBlockersCount: 1,
      isReady: false,
      chain: "active-chain",
    })
    const cluster1 = makeItem({ id: "task:u1", shortId: "t-u11111", title: "Unchained root" })
    const cluster2 = makeItem({
      id: "task:u2",
      shortId: "t-u22222",
      title: "Unchained follow-up",
      blockedBy: ["task:u1"],
      unresolvedBlockersCount: 1,
      isReady: false,
    })
    const solo = makeItem({ id: "task:solo", shortId: "t-s00000", title: "Solo unchained task" })

    const groups = buildChainGroups([namedDone, namedActive1, namedActive2, cluster1, cluster2, solo])
    assert.equal(groups.length, 3)

    const active = groups.filter((g) => matchesChainFilter(g, "active"))
    const blocked = groups.filter((g) => matchesChainFilter(g, "blocked"))
    const completed = groups.filter((g) => matchesChainFilter(g, "completed"))
    assert.equal(active.length, 2)
    assert.equal(blocked.length, 2)
    assert.equal(completed.length, 1)
    assert.equal(completed[0]?.name, "finished-chain")

    const unnamed = groups.find((g) => !g.isNamed)
    assert.ok(unnamed)
    assert.equal(unnamed.name, "Dependency group · t-u11111")
    assert.equal(unnamed.tasks.length, 2)
    assert.equal(unnamed.specialKind, undefined)
  })

  it("classifies special chains distinctly, orders feature chains first, and keeps deferred out of blocked filter", async () => {
    const { buildChainGroups, matchesChainFilter } = await loadChainGraph()
    const featureTask = makeItem({ id: "task:f1", shortId: "t-f11111", title: "Feature step", status: "open", chain: "ui-rollout" })
    const batchActive = makeItem({ id: "task:b1", shortId: "t-b11111", title: "Batch delivery work", status: "blocked", isReady: false, chain: "batch-delivery" })
    const maintResolved = makeItem({ id: "task:m1", shortId: "t-m11111", title: "Maint pass", status: "resolved", isReady: false, chain: "project-maintenance" })
    const deferredParked = makeItem({ id: "task:df1", shortId: "t-df1111", title: "Parked concern", status: "blocked", isReady: false, chain: "deferred" })
    const auditPlan = makeItem({ id: "task:ap1", shortId: "t-ap1111", title: "Audit check", status: "open", isReady: true, isAuditPlan: true, chain: "audit-plans" })

    const groups = buildChainGroups([auditPlan, deferredParked, maintResolved, batchActive, featureTask])
    assert.deepEqual(
      groups.map((g) => g.name),
      ["ui-rollout", "batch-delivery", "project-maintenance", "deferred", "audit-plans"],
    )
    assert.equal(groups[0]?.specialKind, undefined)
    assert.equal(groups[1]?.specialKind, "batch-delivery")
    assert.equal(groups[2]?.specialKind, "project-maintenance")
    assert.equal(groups[3]?.specialKind, "deferred")
    assert.equal(groups[4]?.specialKind, "audit-plans")

    const featureOnly = groups.filter((g) => matchesChainFilter(g, "feature"))
    assert.deepEqual(featureOnly.map((g) => g.name), ["ui-rollout"])

    const specialOnly = groups.filter((g) => matchesChainFilter(g, "special"))
    assert.deepEqual(
      specialOnly.map((g) => g.name),
      ["batch-delivery", "project-maintenance", "deferred", "audit-plans"],
    )

    const blockedOnly = groups.filter((g) => matchesChainFilter(g, "blocked"))
    assert.deepEqual(blockedOnly.map((g) => g.name), ["batch-delivery"])
  })
})
