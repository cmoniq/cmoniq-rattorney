import assert from "node:assert/strict"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath, pathToFileURL } from "node:url"
import type { EffectiveTaskStatus, TaskHoldReason } from "../src/core/task-classification.js"
import type { TaskStatus } from "../src/core/work-model.js"
import { MemoryStore } from "../src/store/memory.js"
import { startRattorneyUiServer } from "../src/ui/server.js"
import type { TaskOverviewItem } from "../src/ui/task-overview-model.js"
import type { IncidentOverviewItem, MemoryOverviewItem } from "../src/ui/work-records-model.js"

interface ProjectGroupsModule {
  UNTAGGED_GROUP_LABEL: string
  isProjectGroupingSupported(view: string): boolean
  isTagGroupingSupported(view: string): boolean
  effectiveGroupBy(view: string, groupBy: string): string
  groupTasksByProject(
    tasks: readonly TaskOverviewItem[],
    sort: string,
    mode?: "tasks" | "closed",
  ): Array<{
    readonly project: string
    readonly tasks: readonly TaskOverviewItem[]
    readonly activeCount: number
    readonly terminalCount: number
    readonly blockedCount: number
    readonly ongoingCount: number
    readonly openCount: number
    readonly waitingCount: number
    readonly openWaitingCount: number
    readonly backlogCount: number
    readonly readyCount: number
    readonly resolvedCount: number
    readonly otherClosedCount: number
  }>
  groupTasksByTag(
    tasks: readonly TaskOverviewItem[],
    sort: string,
    mode?: "tasks" | "closed",
  ): Array<{
    readonly project: string
    readonly tasks: readonly TaskOverviewItem[]
    readonly activeCount: number
    readonly blockedCount: number
    readonly ongoingCount: number
    readonly readyCount: number
    readonly resolvedCount: number
  }>
  sliceGroupedTasks(
    groups: readonly unknown[],
    visibleLimit: number,
  ): {
    readonly groups: ReadonlyArray<{
      readonly group: { readonly project: string }
      readonly visibleTasks: readonly TaskOverviewItem[]
      readonly totalInGroup: number
    }>
    readonly shownCount: number
    readonly totalCount: number
    readonly hiddenGroupsCount: number
  }
  toneForTaskProjectGroup(group: unknown, mode: "tasks" | "closed"): string | undefined
  groupIncidentsByProject(incidents: readonly IncidentOverviewItem[]): Array<{
    readonly project: string
    readonly incidents: readonly IncidentOverviewItem[]
    readonly activeCount: number
    readonly highOrCriticalActiveCount: number
    readonly openCount: number
    readonly investigatingCount: number
    readonly mitigatedCount: number
    readonly resolvedCount: number
  }>
  groupIncidentsByTag(incidents: readonly IncidentOverviewItem[]): Array<{
    readonly project: string
    readonly incidents: readonly IncidentOverviewItem[]
    readonly activeCount: number
    readonly highOrCriticalActiveCount: number
  }>
  groupMemoriesByTag(memories: readonly MemoryOverviewItem[]): Array<{
    readonly tag: string
    readonly memories: readonly MemoryOverviewItem[]
    readonly activeCount: number
    readonly supersededCount: number
  }>
  sliceGroupedIncidents(
    groups: readonly unknown[],
    visibleLimit: number,
  ): {
    readonly groups: ReadonlyArray<{
      readonly group: { readonly project: string }
      readonly visibleIncidents: readonly IncidentOverviewItem[]
      readonly totalInGroup: number
    }>
    readonly shownCount: number
    readonly totalCount: number
    readonly hiddenGroupsCount: number
  }
  toneForIncidentProjectGroup(group: unknown): string | undefined
  areAllProjectsCollapsed(projects: readonly string[], collapsed: ReadonlySet<string>): boolean
  setAllProjectsCollapsed(projects: readonly string[], collapsed: Set<string>, shouldCollapse: boolean): void
  toggleProjectCollapsed(project: string, collapsed: Set<string>): boolean
}

interface FiltersModule {
  readFilterStateFromUrl(search: string): {
    view: string
    sort: string
    groupBy: string
    collapsedProjects: Set<string>
    collapsedTags: Set<string>
    filtersExpanded: boolean
    project: string
    tag: string
  }
  countActiveFilters(state: unknown): number
  resetFilters(state: unknown): void
}

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")

async function loadProjectGroups(): Promise<ProjectGroupsModule> {
  const projectUrl = pathToFileURL(join(PACKAGE_ROOT, "dist", "page", "project-groups.js")).href
  const tagUrl = pathToFileURL(join(PACKAGE_ROOT, "dist", "page", "tag-groups.js")).href
  const [proj, tag] = await Promise.all([import(projectUrl), import(tagUrl)])
  return { ...proj, ...tag } as ProjectGroupsModule
}

async function loadFilters(): Promise<FiltersModule> {
  const url = pathToFileURL(join(PACKAGE_ROOT, "dist", "page", "filters.js")).href
  return (await import(url)) as FiltersModule
}

function deriveFixtureClassification(
  status: TaskStatus,
  unresolvedBlockersCount: number,
  claimActive: boolean,
): { readonly effectiveStatus: EffectiveTaskStatus; readonly holdReasons: readonly TaskHoldReason[] } {
  if (status === "resolved" || status === "declined" || status === "dropped" || status === "superseded") {
    return { effectiveStatus: "closed", holdReasons: [] }
  }
  if (status === "blocked") return { effectiveStatus: "blocked", holdReasons: ["manual-block"] }
  if (status === "ongoing") {
    return { effectiveStatus: "ongoing", holdReasons: claimActive ? [] : ["stale-lease"] }
  }
  if (status === "backlog") return { effectiveStatus: "backlog", holdReasons: [] }
  if (unresolvedBlockersCount > 0) return { effectiveStatus: "waiting", holdReasons: ["predecessors"] }
  return { effectiveStatus: "open", holdReasons: [] }
}

function makeTask(
  overrides: Partial<TaskOverviewItem> & { id: string; shortId: string; title: string; project: string },
): TaskOverviewItem {
  const status: TaskStatus = overrides.status ?? "open"
  const unresolvedBlockersCount = overrides.unresolvedBlockersCount ?? 0
  const claimActive = overrides.claimActive ?? false
  const derived = deriveFixtureClassification(status, unresolvedBlockersCount, claimActive)
  return {
    status,
    effectiveStatus: derived.effectiveStatus,
    holdReasons: derived.holdReasons,
    tags: [],
    blockedBy: [],
    unresolvedBlockersCount,
    deadlockedBlockersCount: 0,
    blockedPredecessorsCount: 0,
    blocksCount: 0,
    claimActive,
    leaseExpired: status === "ongoing" && !claimActive,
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

function makeIncident(
  overrides: Partial<IncidentOverviewItem> & { id: string; title: string; project: string },
): IncidentOverviewItem {
  return {
    severity: "medium",
    status: "open",
    tags: [],
    remediationTasks: [],
    commits: [],
    requestIds: [],
    createdAt: "2026-12-26T01:00:00.000Z",
    updatedAt: "2026-12-26T02:00:00.000Z",
    ...overrides,
  }
}

describe("rattorney UI group-by-project state and grouping logic", () => {
  it("enables project grouping only on Tasks (Cards, Board, Table), Closed, and Incidents", async () => {
    const { isProjectGroupingSupported } = await loadProjectGroups()
    for (const view of ["tickets", "board", "table", "closed", "incidents"]) {
      assert.equal(isProjectGroupingSupported(view), true, `expected ${view} to support project grouping`)
    }
    for (const view of ["requests", "chains", "planned", "changes", "memories"]) {
      assert.equal(isProjectGroupingSupported(view), false, `expected ${view} not to support project grouping`)
    }
  })

  it("parses ?group=project from URL as an opt-in display mode without counting as an active filter", async () => {
    const { readFilterStateFromUrl, countActiveFilters, resetFilters } = await loadFilters()

    const defaultState = readFilterStateFromUrl("")
    assert.equal(defaultState.groupBy, "")
    assert.equal(defaultState.collapsedProjects.size, 0)

    const groupedState = readFilterStateFromUrl("?view=board&group=project")
    assert.equal(groupedState.view, "board")
    assert.equal(groupedState.groupBy, "project")
    assert.equal(groupedState.filtersExpanded, false)
    assert.equal(countActiveFilters(groupedState), 0)

    // Clearing filters resets filter facets while preserving the view's group-by-project mode.
    groupedState.project = "rattorney"
    assert.equal(countActiveFilters(groupedState), 1)
    resetFilters(groupedState)
    assert.equal(groupedState.project, "")
    assert.equal(groupedState.groupBy, "project")

    const invalidGroupState = readFilterStateFromUrl("?group=bogus")
    assert.equal(invalidGroupState.groupBy, "")
  })

  it("groups tasks by project, computes accurate counts, and orders groups by active sort mode", async () => {
    const { groupTasksByProject, toneForTaskProjectGroup } = await loadProjectGroups()

    const tBlocked = makeTask({
      id: "task:1",
      shortId: "t-111111",
      title: "Blocked task",
      project: "zeta",
      status: "blocked",
      isReady: false,
      createdAt: "2026-12-20T01:00:00.000Z",
      updatedAt: "2026-12-20T02:00:00.000Z",
    })
    const tOngoingExpiredLease = makeTask({
      id: "task:2",
      shortId: "t-222222",
      title: "Ongoing with expired lease",
      project: "middle",
      status: "ongoing",
      isReady: true,
      createdAt: "2026-12-22T01:00:00.000Z",
      updatedAt: "2026-12-25T10:00:00.000Z",
    })
    const tOpenWaiting = makeTask({
      id: "task:3",
      shortId: "t-333333",
      title: "Open waiting on blocker",
      project: "middle",
      status: "open",
      isReady: false,
      unresolvedBlockersCount: 1,
      createdAt: "2026-12-22T02:00:00.000Z",
      updatedAt: "2026-12-22T03:00:00.000Z",
    })
    const tReady = makeTask({
      id: "task:4",
      shortId: "t-444444",
      title: "Ready task",
      project: "alpha",
      status: "open",
      isReady: true,
      createdAt: "2026-12-27T01:00:00.000Z",
      updatedAt: "2026-12-27T09:00:00.000Z",
    })
    const tBacklog = makeTask({
      id: "task:5",
      shortId: "t-555555",
      title: "Backlog item",
      project: "beta",
      status: "backlog",
      isReady: false,
      createdAt: "2026-12-21T01:00:00.000Z",
      updatedAt: "2026-12-21T02:00:00.000Z",
    })

    const input = [tReady, tBacklog, tOngoingExpiredLease, tOpenWaiting, tBlocked]

    const byStatus = groupTasksByProject(input, "status", "tasks")
    assert.deepEqual(
      byStatus.map((g) => g.project),
      ["zeta", "middle", "alpha", "beta"],
    )
    assert.equal(toneForTaskProjectGroup(byStatus[0], "tasks"), "bad")
    assert.equal(toneForTaskProjectGroup(byStatus[1], "tasks"), "warn")
    assert.equal(toneForTaskProjectGroup(byStatus[2], "tasks"), "good")
    assert.equal(toneForTaskProjectGroup(byStatus[3], "tasks"), "other")

    // Verify waitingCount separates dependency-blocked tasks from actionable open tasks,
    // while expired-lease ongoing tasks stay in ongoing (with stale-lease) yet remain ready.
    const middle = byStatus[1]!
    assert.equal(middle.ongoingCount, 1)
    assert.equal(middle.readyCount, 1)
    assert.equal(middle.openCount, 0)
    assert.equal(middle.waitingCount, 1)
    assert.equal(middle.openWaitingCount, 1)

    const byProjectAlpha = groupTasksByProject(input, "project", "tasks")
    assert.deepEqual(
      byProjectAlpha.map((g) => g.project),
      ["alpha", "beta", "middle", "zeta"],
    )

    const byUpdated = groupTasksByProject(input, "updated", "tasks")
    assert.deepEqual(
      byUpdated.map((g) => g.project),
      ["alpha", "middle", "beta", "zeta"],
    )

    const byCreated = groupTasksByProject(input, "created", "tasks")
    assert.deepEqual(
      byCreated.map((g) => g.project),
      ["alpha", "middle", "beta", "zeta"],
    )
  })

  it("orders closed project groups by newest closedAt and budgets visibleLimit cleanly across groups", async () => {
    const { groupTasksByProject, sliceGroupedTasks, toneForTaskProjectGroup } = await loadProjectGroups()

    const c1 = makeTask({
      id: "task:c1",
      shortId: "t-c11111",
      title: "Newest closed",
      project: "wotter",
      status: "resolved",
      isReady: false,
      closedAt: "2026-12-27T12:00:00.000Z",
    })
    const c2 = makeTask({
      id: "task:c2",
      shortId: "t-c22222",
      title: "Second wotter closed",
      project: "wotter",
      status: "resolved",
      isReady: false,
      closedAt: "2026-12-27T11:00:00.000Z",
    })
    const c3 = makeTask({
      id: "task:c3",
      shortId: "t-c33333",
      title: "Dropped reqcoon",
      project: "reqcoon",
      status: "dropped",
      isReady: false,
      closedAt: "2026-12-26T09:00:00.000Z",
    })
    const c4 = makeTask({
      id: "task:c4",
      shortId: "t-c44444",
      title: "Older rattorney",
      project: "rattorney",
      status: "resolved",
      isReady: false,
      closedAt: "2026-12-25T08:00:00.000Z",
    })

    const groups = groupTasksByProject([c4, c3, c1, c2], "status", "closed")
    assert.deepEqual(
      groups.map((g) => g.project),
      ["wotter", "reqcoon", "rattorney"],
    )
    assert.equal(toneForTaskProjectGroup(groups[0], "closed"), "good")
    assert.equal(toneForTaskProjectGroup(groups[1], "closed"), "other")

    const sliced = sliceGroupedTasks(groups, 2)
    assert.equal(sliced.shownCount, 2)
    assert.equal(sliced.totalCount, 4)
    assert.equal(sliced.hiddenGroupsCount, 2)
    assert.equal(sliced.groups.length, 1)
    assert.equal(sliced.groups[0]?.group.project, "wotter")
    assert.equal(sliced.groups[0]?.visibleTasks.length, 2)
  })

  it("groups incidents by project with critical/high active first and tracks collapse state cleanly", async () => {
    const {
      groupIncidentsByProject,
      sliceGroupedIncidents,
      toneForIncidentProjectGroup,
      areAllProjectsCollapsed,
      setAllProjectsCollapsed,
      toggleProjectCollapsed,
    } = await loadProjectGroups()

    const i1 = makeIncident({
      id: "inc:1",
      title: "Resolved blip",
      project: "alpha",
      severity: "low",
      status: "resolved",
      updatedAt: "2026-12-27T10:00:00.000Z",
    })
    const i2 = makeIncident({
      id: "inc:2",
      title: "Active medium",
      project: "beta",
      severity: "medium",
      status: "investigating",
      updatedAt: "2026-12-27T11:00:00.000Z",
    })
    const i3 = makeIncident({
      id: "inc:3",
      title: "Active critical",
      project: "gamma",
      severity: "critical",
      status: "open",
      updatedAt: "2026-12-26T08:00:00.000Z",
    })

    const groups = groupIncidentsByProject([i1, i2, i3])
    assert.deepEqual(
      groups.map((g) => g.project),
      ["gamma", "beta", "alpha"],
    )
    assert.equal(toneForIncidentProjectGroup(groups[0]), "bad")
    assert.equal(toneForIncidentProjectGroup(groups[1]), "warn")
    assert.equal(toneForIncidentProjectGroup(groups[2]), "good")

    const sliced = sliceGroupedIncidents(groups, 2)
    assert.equal(sliced.shownCount, 2)
    assert.equal(sliced.hiddenGroupsCount, 1)

    const projects = ["gamma", "beta", "alpha"]
    const collapsed = new Set<string>()
    assert.equal(areAllProjectsCollapsed(projects, collapsed), false)

    assert.equal(toggleProjectCollapsed("gamma", collapsed), true)
    assert.equal(collapsed.has("gamma"), true)
    assert.equal(areAllProjectsCollapsed(projects, collapsed), false)

    setAllProjectsCollapsed(projects, collapsed, true)
    assert.equal(areAllProjectsCollapsed(projects, collapsed), true)

    assert.equal(toggleProjectCollapsed("beta", collapsed), false)
    assert.equal(areAllProjectsCollapsed(projects, collapsed), false)

    setAllProjectsCollapsed(projects, collapsed, false)
    assert.equal(collapsed.size, 0)
  })

  it("supports tag grouping on Tasks, Closed, Incidents, and Memories, with multi-tag membership and Untagged last", async () => {
    const {
      UNTAGGED_GROUP_LABEL,
      isTagGroupingSupported,
      effectiveGroupBy,
      groupTasksByTag,
      groupIncidentsByTag,
      groupMemoriesByTag,
    } = await loadProjectGroups()
    const { readFilterStateFromUrl, countActiveFilters, resetFilters } = await loadFilters()

    for (const view of ["tickets", "board", "table", "closed", "incidents", "memories"]) {
      assert.equal(isTagGroupingSupported(view), true, `expected ${view} to support tag grouping`)
    }
    for (const view of ["requests", "chains", "planned", "changes"]) {
      assert.equal(isTagGroupingSupported(view), false, `expected ${view} not to support tag grouping`)
    }
    assert.equal(effectiveGroupBy("memories", "project"), "")
    assert.equal(effectiveGroupBy("memories", "tag"), "tag")

    const tagState = readFilterStateFromUrl("?view=memories&group=tag&tag=area:ui")
    assert.equal(tagState.groupBy, "tag")
    assert.equal(tagState.tag, "area:ui")
    assert.equal(countActiveFilters(tagState), 1)
    resetFilters(tagState)
    assert.equal(tagState.tag, "")
    assert.equal(tagState.groupBy, "tag")

    const multiTask = makeTask({
      id: "task:m",
      shortId: "t-mmmmmm",
      title: "Tagged task",
      project: "rattorney",
      status: "ongoing",
      tags: ["area:ui", "release-2"],
    })
    const untaggedBlocked = makeTask({
      id: "task:u",
      shortId: "t-uuuuuu",
      title: "Untagged blocked task",
      project: "rattorney",
      status: "blocked",
      isReady: false,
      tags: [],
    })
    const taskTagGroups = groupTasksByTag([untaggedBlocked, multiTask], "status", "tasks")
    assert.deepEqual(
      taskTagGroups.map((g) => g.project),
      ["area:ui", "release-2", UNTAGGED_GROUP_LABEL],
    )
    assert.equal(taskTagGroups[0]?.tasks[0]?.id, "task:m")
    assert.equal(taskTagGroups[1]?.tasks[0]?.id, "task:m")
    assert.equal(taskTagGroups[2]?.tasks[0]?.id, "task:u")

    const incTagged = makeIncident({
      id: "inc:t",
      title: "Tagged incident",
      project: "rattorney",
      tags: ["ops", "area:ui"],
    })
    const incUntagged = makeIncident({
      id: "inc:u",
      title: "Untagged critical incident",
      project: "rattorney",
      severity: "critical",
      tags: [],
    })
    const incTagGroups = groupIncidentsByTag([incUntagged, incTagged])
    assert.equal(incTagGroups.at(-1)?.project, UNTAGGED_GROUP_LABEL)
    assert.deepEqual(
      incTagGroups.slice(0, 2).map((g) => g.project),
      ["area:ui", "ops"],
    )

    const memGroups = groupMemoriesByTag([
      {
        id: "mem:u",
        title: "Untagged memory",
        date: "2026-12-27",
        tags: [],
        body: "Body",
        supersedes: [],
        supersededBy: [],
        createdAt: "2026-12-27T01:00:00.000Z",
      },
      {
        id: "mem:t",
        title: "Tagged memory",
        date: "2026-12-27",
        tags: ["area:ui", "release-2"],
        body: "Body",
        supersedes: [],
        supersededBy: [],
        createdAt: "2026-12-27T01:00:00.000Z",
      },
    ])
    assert.deepEqual(
      memGroups.map((g) => g.tag),
      ["area:ui", "release-2", UNTAGGED_GROUP_LABEL],
    )
  })

  it("serves the accessible Flat / Project / Tag group switcher and tag filter over HTTP on GET /", async () => {
    const store = new MemoryStore()
    await store.init()
    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
    })
    try {
      const res = await fetch(server.url)
      assert.equal(res.status, 200)
      assert.match(res.headers.get("content-type") ?? "", /text\/html/)
      const html = await res.text()
      assert.match(html, /id="group-switcher"/)
      assert.match(html, /data-group-by=""[^>]*aria-pressed="true"/)
      assert.match(html, /data-group-by="project"/)
      assert.match(html, /data-group-by="tag"/)
      assert.match(html, /id="tag-select"/)
      assert.match(html, /id="board-group-bar"/)
      assert.match(html, /id="tickets-group-actions"/)
      assert.match(html, /id="table-group-actions"/)
    } finally {
      await server.close()
    }
  })
})
