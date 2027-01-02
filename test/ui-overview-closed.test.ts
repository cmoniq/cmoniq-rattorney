import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { TaskOverviewItem } from "../page/types.js"

const BASE_NOW_MS = Date.parse("2026-12-30T10:00:00.000Z")

interface StubNode {
  tagName: string
  className: string
  textContent: string
  type: string
  dataset: Record<string, string>
  attributes: Record<string, string>
  children: StubNode[]
  listeners: Record<string, Array<(event?: unknown) => void>>
  readonly childElementCount: number
  appendChild(child: StubNode): StubNode
  replaceChildren(...nodes: StubNode[]): void
  setAttribute(name: string, value: string): void
  addEventListener(type: string, fn: (event?: unknown) => void): void
  click(): void
}

function makeStubEl(tagName: string): StubNode {
  return {
    tagName: tagName.toUpperCase(),
    className: "",
    textContent: "",
    type: "",
    dataset: {},
    attributes: {},
    children: [],
    listeners: {},
    get childElementCount() {
      return this.children.filter((c) => c.tagName !== "#TEXT").length
    },
    appendChild(child: StubNode) {
      this.children.push(child)
      return child
    },
    replaceChildren(...nodes: StubNode[]) {
      this.children = [...nodes]
    },
    setAttribute(name: string, value: string) {
      this.attributes[name] = value
      if (name === "class") this.className = value
    },
    addEventListener(type: string, fn: (event?: unknown) => void) {
      ;(this.listeners[type] ??= []).push(fn)
    },
    click() {
      for (const fn of this.listeners.click ?? []) fn({ stopPropagation() {}, preventDefault() {} })
    },
  }
}

function flatten(root: StubNode): StubNode[] {
  return [root, ...root.children.flatMap(flatten)]
}

function textOf(root: StubNode): string {
  return flatten(root)
    .map((n) => n.textContent)
    .filter(Boolean)
    .join(" ")
}

async function withStubDom<T>(fn: () => Promise<T>): Promise<T> {
  const prevDoc = (globalThis as { document?: unknown }).document
  ;(globalThis as { document?: unknown }).document = {
    createElement: (tag: string) => makeStubEl(tag),
    createTextNode: (text: string) => Object.assign(makeStubEl("#TEXT"), { textContent: text }),
    querySelector: () => null,
  }
  try {
    return await fn()
  } finally {
    ;(globalThis as { document?: unknown }).document = prevDoc
  }
}

function makeClosedItem(overrides: Partial<TaskOverviewItem> & { id: string; title: string }): TaskOverviewItem {
  return {
    shortId: `t-${overrides.id.slice(-6).padStart(6, "0")}`,
    project: "rattorney",
    status: "resolved",
    effectiveStatus: "closed",
    holdReasons: [],
    tags: [],
    isAuditPlan: false,
    isReady: false,
    claimActive: false,
    leaseExpired: false,
    blockedBy: [],
    unresolvedBlockersCount: 0,
    blockedPredecessorsCount: 0,
    deadlockedBlockersCount: 0,
    blocksCount: 0,
    verificationSummary: { total: 0, passed: 0, failed: 0, pending: 0, skipped: 0 },
    requirementsCount: 0,
    notesCount: 0,
    commitsCount: 0,
    createdAt: "2026-12-28T08:00:00.000Z",
    updatedAt: "2026-12-30T08:00:00.000Z",
    ...overrides,
  }
}

describe("rattorney UI Overview Last closed section (SRQ-RAT-212)", () => {
  it("renders Last closed directly under Running now sorted newest-first with detail click and All closed jump", async () => {
    await withStubDom(async () => {
      const overviewMod = await import(new URL("../page/render-overview.js", import.meta.url).href)

      const closedOldest = makeClosedItem({
        id: "task:cl-1",
        shortId: "t-cl0001",
        title: "Oldest closed task",
        status: "resolved",
        closedAt: "2026-12-28T10:00:00.000Z",
        updatedAt: "2026-12-28T10:00:00.000Z",
      })
      const closedThird = makeClosedItem({
        id: "task:cl-2",
        shortId: "t-cl0002",
        title: "Superseded experiment",
        status: "superseded",
        closedAt: "2026-12-29T18:00:00.000Z",
        updatedAt: "2026-12-29T18:00:00.000Z",
      })
      const closedSecond = makeClosedItem({
        id: "task:cl-3",
        shortId: "t-cl0003",
        title: "Second most recent close",
        status: "declined",
        updatedAt: "2026-12-30T08:00:00.000Z",
      })
      const closedNewest = makeClosedItem({
        id: "task:cl-4",
        shortId: "t-cl0004",
        title: "Just landed fix",
        status: "resolved",
        closedAt: "2026-12-30T09:45:00.000Z",
        updatedAt: "2026-12-30T09:45:00.000Z",
      })

      const overviewEl = makeStubEl("section")
      let selectedTaskId = ""
      let switchedView = ""
      overviewMod.renderOverviewView(
        overviewEl,
        {
          overview: {
            generatedAt: "2026-12-30T10:00:00.000Z",
            readOnly: true,
            includeAuditPlans: false,
            counts: {
              total: 4,
              active: 0,
              terminal: 4,
              byStatus: { backlog: 0, open: 0, ongoing: 0, blocked: 0, resolved: 2, dropped: 0, declined: 1, superseded: 1 },
              byEffectiveStatus: { blocked: 0, ongoing: 0, open: 0, waiting: 0, backlog: 0, closed: 4 },
              ready: 0,
              claimed: 0,
              blocked: 0,
              waiting: 0,
              staleLease: 0,
              vetoed: 0,
              batch: 0,
              auditPlansHidden: 0,
              auditPlansTotal: 0,
            },
            projects: [],
            chains: [],
            tags: [],
            models: [],
            tasks: [closedOldest, closedThird, closedSecond, closedNewest],
            totalMatching: 4,
          },
          live: null,
          incidents: null,
          quotapus: null,
          nowMs: BASE_NOW_MS,
        },
        {
          onSelectTask: (id: string) => { selectedTaskId = id },
          onLaunchTask: () => {},
          onHandBackTask: () => {},
          onSelectLiveRequest: () => {},
          onLoadSession: () => {},
          onResumeSession: () => {},
          onSelectIncident: () => {},
          onOpenLiveAttention: () => {},
          onOpenLiveWorkspace: () => {},
          onOpenTasksFilter: () => {},
          onSwitchView: (view: string) => { switchedView = view },
          onOpenBackend: () => {},
          onOpenQuotapus: () => {},
        },
      )

      const allOv = flatten(overviewEl)
      const sideRail = allOv.find((n) => n.className === "overview-side-rail")!
      assert.deepEqual(
        sideRail.children.map((child) => child.dataset.overviewSection),
        ["running", "last-closed", "ready"],
        "Last closed sits directly under Running now above Ready to start",
      )

      const closedSection = allOv.find((n) => n.dataset.overviewSection === "last-closed")!
      const closedCards = flatten(closedSection).filter((n) => n.className.includes("lc-rat-ticket is-ready"))
      assert.equal(closedCards.length, 3, "Last closed caps rendered cards at 3")
      assert.deepEqual(
        closedCards.map((c) => c.dataset.taskId),
        ["task:cl-4", "task:cl-3", "task:cl-2"],
        "Last closed sorts newest-first by closedAt falling back to updatedAt",
      )
      assert.ok(textOf(closedSection).includes("View all 4 closed tasks →"))

      const resolvedPill = flatten(closedCards[0]!).find((n) => n.className === "lc-rat-ticket-state")!
      assert.ok(flatten(resolvedPill).some((n) => n.tagName === "SVG" && n.className === "lc-icon"))
      assert.ok(textOf(resolvedPill).includes("Resolved"))
      const declinedPill = flatten(closedCards[1]!).find((n) => n.className === "lc-rat-ticket-state")!
      assert.ok(textOf(declinedPill).includes("Declined"))

      flatten(closedCards[0]!).find((n) => n.dataset.action === "overview-closed-details")!.click()
      assert.equal(selectedTaskId, "task:cl-4")

      flatten(closedCards[1]!).find((n) => n.className.includes("overview-item-title"))!.click()
      assert.equal(selectedTaskId, "task:cl-3")

      flatten(closedSection).find((n) => n.dataset.action === "overview-all-closed")!.click()
      assert.equal(switchedView, "closed")

      switchedView = ""
      flatten(closedSection).find((n) => n.dataset.action === "overview-more-closed")!.click()
      assert.equal(switchedView, "closed")
    })
  })

  it("encodes all 12 task states visually and limits card actions to state-fitting verbs across small and full forms (SRQ-RAT-212, SRQ-RAT-213)", async () => {
    await withStubDom(async () => {
      const stateMod = await import(new URL("../page/task-state-presentation.js", import.meta.url).href)
      const ticketMod = await import(new URL("../page/render-ticket.js", import.meta.url).href)
      const launchCtrlMod = await import(new URL("../page/launch-controls.js", import.meta.url).href)
      const ideLaunchMod = await import(new URL("../page/ide-launch.js", import.meta.url).href)
      const overviewMod = await import(new URL("../page/render-overview.js", import.meta.url).href)

      const toast = makeStubEl("div")
      const controller = ideLaunchMod.createTaskLaunchController(toast)
      controller.setLauncher({
        enabled: true,
        terminal: "ghostty",
        ides: [{ id: "opencode", label: "OpenCode", shortLabel: "OC", available: true }],
      })

      const fixtures: Array<{
        readonly expectedState: string
        readonly expectedStubLabel: string
        readonly expectedLaunchMode: "hand-back" | "reclaim" | "launch" | "none"
        readonly item: TaskOverviewItem
      }> = [
        {
          expectedState: "needs-human",
          expectedStubLabel: "Review task…",
          expectedLaunchMode: "hand-back",
          item: makeClosedItem({
            id: "task:st-human",
            title: "Human review",
            status: "open",
            effectiveStatus: "blocked",
            holdReasons: ["human-handoff"],
            handoff: { to: "human", summary: "Check contrast", at: "2026-12-30T09:00:00.000Z" },
          }),
        },
        {
          expectedState: "blocked",
          expectedStubLabel: "Unblock…",
          expectedLaunchMode: "none",
          item: makeClosedItem({
            id: "task:st-manual-blk",
            title: "Manual block",
            status: "blocked",
            effectiveStatus: "blocked",
            holdReasons: ["manual-block"],
          }),
        },
        {
          expectedState: "blocked",
          expectedStubLabel: "View blockers",
          expectedLaunchMode: "none",
          item: makeClosedItem({
            id: "task:st-up-blk",
            title: "Upstream blocked",
            status: "open",
            effectiveStatus: "blocked",
            holdReasons: ["blocked-predecessor"],
            unresolvedBlockersCount: 1,
            blockedPredecessorsCount: 1,
          }),
        },
        {
          expectedState: "vetoed",
          expectedStubLabel: "Inspect veto",
          expectedLaunchMode: "none",
          item: makeClosedItem({
            id: "task:st-veto",
            title: "Vetoed task",
            status: "open",
            effectiveStatus: "blocked",
            holdReasons: ["vetoed"],
            veto: { at: "2026-12-30T09:00:00.000Z", reason: "Hold for release" },
          }),
        },
        {
          expectedState: "ongoing",
          expectedStubLabel: "Details",
          expectedLaunchMode: "none",
          item: makeClosedItem({
            id: "task:st-ongoing",
            title: "Running task",
            status: "ongoing",
            effectiveStatus: "ongoing",
            claimActive: true,
            leaseExpired: false,
            claim: {
              sessionId: "ses-external-1",
              claimedAt: "2026-12-30T09:00:00.000Z",
              leaseExpiresAt: "2026-12-30T11:00:00.000Z",
              attempt: 1,
            },
          }),
        },
        {
          expectedState: "stale-lease",
          expectedStubLabel: "Details",
          expectedLaunchMode: "reclaim",
          item: makeClosedItem({
            id: "task:st-stale",
            title: "Expired lease task",
            status: "ongoing",
            effectiveStatus: "ongoing",
            holdReasons: ["stale-lease"],
            claimActive: false,
            leaseExpired: true,
            claim: {
              sessionId: "ses-gone-1",
              claimedAt: "2026-12-30T06:00:00.000Z",
              leaseExpiresAt: "2026-12-30T08:00:00.000Z",
              attempt: 1,
            },
          }),
        },
        {
          expectedState: "open",
          expectedStubLabel: "Details",
          expectedLaunchMode: "launch",
          item: makeClosedItem({
            id: "task:st-open",
            title: "Open ready task",
            status: "open",
            effectiveStatus: "open",
            isReady: true,
          }),
        },
        {
          expectedState: "waiting",
          expectedStubLabel: "Details",
          expectedLaunchMode: "none",
          item: makeClosedItem({
            id: "task:st-wait",
            title: "Waiting task",
            status: "open",
            effectiveStatus: "waiting",
            holdReasons: ["quota-window"],
          }),
        },
        {
          expectedState: "backlog",
          expectedStubLabel: "Details",
          expectedLaunchMode: "none",
          item: makeClosedItem({
            id: "task:st-backlog",
            title: "Backlog task",
            status: "backlog",
            effectiveStatus: "backlog",
            holdReasons: ["wake-up"],
          }),
        },
        {
          expectedState: "resolved",
          expectedStubLabel: "Details",
          expectedLaunchMode: "none",
          item: makeClosedItem({ id: "task:st-resolved", title: "Resolved task", status: "resolved" }),
        },
        {
          expectedState: "declined",
          expectedStubLabel: "Details",
          expectedLaunchMode: "none",
          item: makeClosedItem({ id: "task:st-declined", title: "Declined task", status: "declined" }),
        },
        {
          expectedState: "dropped",
          expectedStubLabel: "Details",
          expectedLaunchMode: "none",
          item: makeClosedItem({ id: "task:st-dropped", title: "Dropped task", status: "dropped" }),
        },
        {
          expectedState: "superseded",
          expectedStubLabel: "Details",
          expectedLaunchMode: "none",
          item: makeClosedItem({ id: "task:st-superseded", title: "Superseded task", status: "superseded" }),
        },
      ]

      for (const spec of fixtures) {
        assert.equal(stateMod.deriveTaskVisualState(spec.item), spec.expectedState)
        assert.equal(stateMod.stubActionForTask(spec.item).label, spec.expectedStubLabel)
        assert.equal(stateMod.cardLaunchActionModeForTask(spec.item), spec.expectedLaunchMode)

        const fullCard = ticketMod.renderTaskTicket(spec.item, {
          selectedTaskId: "",
          nowMs: BASE_NOW_MS,
          launcher: controller,
          onSelectTask: () => {},
        })
        assert.ok(fullCard.className.includes("lc-rat-task-card"))
        assert.equal(fullCard.dataset.taskState, spec.expectedState)
        const stubBtn = flatten(fullCard).find((n) => n.className.includes("ticket-open-btn"))!
        assert.equal(stubBtn.textContent, spec.expectedStubLabel)

        const toggleRow = launchCtrlMod.renderTaskSelectToggle(spec.item, controller, "card")
        if (spec.expectedLaunchMode === "none") {
          assert.equal(toggleRow, undefined, `${spec.expectedState} must not offer card launch controls`)
        } else {
          assert.ok(toggleRow, `${spec.expectedState} must expose card action row`)
          const rowText = textOf(toggleRow)
          if (spec.expectedLaunchMode === "hand-back") assert.ok(rowText.includes("Hand back…"))
          if (spec.expectedLaunchMode === "reclaim") assert.ok(rowText.includes("Reclaim…") && rowText.includes("+ Queue"))
          if (spec.expectedLaunchMode === "launch") assert.ok(rowText.includes("Launch") && rowText.includes("+ Queue"))
        }
      }

      // Overview Running now exposes Reclaim… on stale-lease and Details on live ongoing task
      const staleItem = fixtures.find((f) => f.expectedState === "stale-lease")!.item
      const ongoingItem = fixtures.find((f) => f.expectedState === "ongoing")!.item
      const ovEl = makeStubEl("section")
      let reclaimedId = ""
      let inspectedId = ""
      overviewMod.renderOverviewView(
        ovEl,
        {
          overview: {
            generatedAt: "2026-12-30T10:00:00.000Z",
            readOnly: true,
            includeAuditPlans: false,
            counts: {
              total: 2,
              active: 2,
              terminal: 0,
              byStatus: { backlog: 0, open: 0, ongoing: 2, blocked: 0, resolved: 0, dropped: 0, declined: 0, superseded: 0 },
              byEffectiveStatus: { blocked: 0, ongoing: 2, open: 0, waiting: 0, backlog: 0, closed: 0 },
              ready: 0,
              claimed: 1,
              blocked: 0,
              waiting: 0,
              staleLease: 1,
              vetoed: 0,
              batch: 0,
              auditPlansHidden: 0,
              auditPlansTotal: 0,
            },
            projects: [],
            chains: [],
            tags: [],
            models: [],
            tasks: [ongoingItem, staleItem],
            totalMatching: 2,
          },
          live: null,
          incidents: null,
          quotapus: null,
          nowMs: BASE_NOW_MS,
        },
        {
          onSelectTask: (id: string) => { inspectedId = id },
          onLaunchTask: (t: TaskOverviewItem) => { reclaimedId = t.id },
          onHandBackTask: () => {},
          onSelectLiveRequest: () => {},
          onLoadSession: () => {},
          onResumeSession: () => {},
          onSelectIncident: () => {},
          onOpenLiveAttention: () => {},
          onOpenLiveWorkspace: () => {},
          onOpenTasksFilter: () => {},
          onSwitchView: () => {},
          onOpenBackend: () => {},
          onOpenQuotapus: () => {},
        },
      )

      const runCards = flatten(ovEl).filter((n) => n.dataset.overviewSection === "running").flatMap(flatten)
      const ongoingCard = runCards.find((n) => n.dataset.taskId === ongoingItem.id)!
      const staleCard = runCards.find((n) => n.dataset.taskId === staleItem.id)!
      assert.equal(ongoingCard.dataset.taskState, "ongoing")
      assert.equal(staleCard.dataset.taskState, "stale-lease")
      flatten(ongoingCard).find((n) => n.dataset.action === "overview-ongoing-details")!.click()
      flatten(staleCard).find((n) => n.dataset.action === "overview-reclaim")!.click()
      assert.equal(inspectedId, ongoingItem.id)
      assert.equal(reclaimedId, staleItem.id)

      // Ongoing execution provenance (host, model, taskybara) and full-card Open session parity
      const taskybaraTask = makeClosedItem({
        id: "task:st-tkb",
        title: "Autonomous batch check",
        status: "ongoing",
        effectiveStatus: "ongoing",
        claimActive: true,
        claim: {
          sessionId: "taskybara-run-42",
          claimedAt: "2026-12-30T09:00:00.000Z",
          leaseExpiresAt: "2026-12-30T11:00:00.000Z",
          attempt: 1,
        },
        batch: { model: "claude-sonnet-4", roomEstimate: 0.2 },
        delivery: { next: "verify", branch: "b1", worktree: "/wt/1", host: "build-node" },
      })
      const tkbCard = ticketMod.renderTaskTicket(taskybaraTask, {
        selectedTaskId: "",
        nowMs: BASE_NOW_MS,
        launcher: controller,
        executionContext: { localHost: "workstation-a" },
        onSelectTask: () => {},
      })
      const tkbText = textOf(tkbCard)
      assert.ok(flatten(tkbCard).some((n) => n.dataset.runner === "taskybara"), "taskybara ongoing card must show runner badge")
      assert.ok(tkbText.includes("@ build-node"), "ongoing card must show running machine")
      assert.ok(tkbText.includes("claude-sonnet-4"), "ongoing card must show running model")

      let openedSes = ""
      const liveClaimedCard = ticketMod.renderTaskTicket(ongoingItem, {
        selectedTaskId: "",
        nowMs: BASE_NOW_MS,
        launcher: controller,
        executionContext: {
          localHost: "workstation-a",
          liveSessions: [{
            session: "ses-external-1",
            ide: "opencode",
            messageId: "m1",
            messageState: "working",
            promptPreview: "Work",
            pathsCount: 0,
            paths: [],
            receivedAt: "2026-12-30T09:00:00.000Z",
            updatedAt: "2026-12-30T09:59:00.000Z",
            needsAttentionCount: 0,
            workingCount: 1,
            requests: [],
          }],
          onOpenSession: (sid: string) => { openedSes = sid },
        },
        onSelectTask: () => {},
      })
      assert.ok(textOf(liveClaimedCard).includes("@ workstation-a"), "local live ongoing card inherits localHost")
      flatten(liveClaimedCard).find((n) => n.dataset.action === "card-open-session")!.click()
      assert.equal(openedSes, "ses-external-1", "full ongoing card exposes Open session matching compact card")
    })
  })
})
