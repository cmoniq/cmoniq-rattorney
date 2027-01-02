import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { describe, it } from "node:test"
import { fileURLToPath } from "node:url"
import type { TaskDetail, TaskOverviewCounts, TaskOverviewItem } from "../page/types.js"

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
const BASE_NOW_MS = Date.parse("2026-12-30T10:00:00.000Z")

interface StubNode {
  tagName: string
  id: string
  className: string
  textContent: string
  value: string
  hidden: boolean
  disabled: boolean
  open: boolean
  type: string
  tabIndex: number
  dataset: Record<string, string>
  attributes: Record<string, string>
  children: StubNode[]
  listeners: Record<string, Array<(event?: unknown) => void>>
  classList: {
    add: (...names: string[]) => void
    remove: (...names: string[]) => void
    contains: (name: string) => boolean
  }
  readonly childElementCount: number
  appendChild(child: StubNode): StubNode
  append(...nodes: Array<StubNode | string>): void
  replaceChildren(...nodes: StubNode[]): void
  setAttribute(name: string, value: string): void
  getAttribute(name: string): string | null
  removeAttribute(name: string): void
  addEventListener(type: string, fn: (event?: unknown) => void): void
  click(): void
  focus(): void
}

function makeStubEl(tagName: string): StubNode {
  const node: StubNode = {
    tagName: tagName.toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    open: false,
    type: "",
    tabIndex: 0,
    dataset: {},
    attributes: {},
    children: [],
    listeners: {},
    classList: {
      add(...names: string[]) {
        const set = new Set(node.className.split(/\s+/).filter(Boolean))
        for (const n of names) set.add(n)
        node.className = [...set].join(" ")
      },
      remove(...names: string[]) {
        const set = new Set(node.className.split(/\s+/).filter(Boolean))
        for (const n of names) set.delete(n)
        node.className = [...set].join(" ")
      },
      contains(name: string) {
        return node.className.split(/\s+/).includes(name)
      },
    },
    get childElementCount() {
      return this.children.filter((c) => c.tagName !== "#TEXT").length
    },
    appendChild(child: StubNode) {
      this.children.push(child)
      return child
    },
    append(...nodes: Array<StubNode | string>) {
      for (const item of nodes) {
        if (typeof item === "string") this.children.push(Object.assign(makeStubEl("#TEXT"), { textContent: item }))
        else this.children.push(item)
      }
    },
    replaceChildren(...nodes: StubNode[]) {
      this.children = [...nodes]
    },
    setAttribute(name: string, value: string) {
      this.attributes[name] = value
      if (name === "id") this.id = value
    },
    getAttribute(name: string) {
      return this.attributes[name] ?? null
    },
    removeAttribute(name: string) {
      delete this.attributes[name]
    },
    addEventListener(type: string, fn: (event?: unknown) => void) {
      ;(this.listeners[type] ??= []).push(fn)
    },
    click() {
      for (const fn of this.listeners.click ?? []) fn({ stopPropagation() {}, preventDefault() {} })
    },
    focus() {},
  }
  return node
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
    createElementNS: (_ns: string, tag: string) => makeStubEl(tag),
    createTextNode: (text: string) => Object.assign(makeStubEl("#TEXT"), { textContent: text }),
    querySelector: () => null,
  }
  try {
    return await fn()
  } finally {
    ;(globalThis as { document?: unknown }).document = prevDoc
  }
}

function makeItem(overrides: Partial<TaskOverviewItem> & { id: string; title: string }): TaskOverviewItem {
  return {
    shortId: `t-${overrides.id.slice(-6).padStart(6, "0")}`,
    project: "rattorney",
    status: "open",
    effectiveStatus: "open",
    holdReasons: [],
    tags: [],
    isAuditPlan: false,
    isReady: true,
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
    createdAt: "2026-12-29T08:00:00.000Z",
    updatedAt: "2026-12-30T08:00:00.000Z",
    ...overrides,
  }
}

describe("rattorney UI triage views, canonical folding, handoff parity, and attention budget (SRQ-RAT-212, SRQ-RAT-213, WF-RAT-03)", () => {
  it("contains zero continuous infinite rest animations in page.css (SRQ-RAT-212)", () => {
    const css = readFileSync(join(PACKAGE_ROOT, "page", "page.css"), "utf8")
    assert.equal(css.includes("live-dot-pulse"), false)
    assert.equal(css.includes("is-live-pulse"), false)
    assert.equal(/animation\s*:[^;]*\binfinite\b/i.test(css), false, "page.css must have zero continuous rest animations")
  })

  it("folds Waiting and Backlog in default Tasks cards & board, auto-expands on search/filter, and surfaces calm cue", async () => {
    await withStubDom(async () => {
      const filters = await import(new URL("../page/filters.js", import.meta.url).href)
      const ticketsViewMod = await import(new URL("../page/render-tickets-view.js", import.meta.url).href)
      const boardMod = await import(new URL("../page/render-board.js", import.meta.url).href)

      const humanTask = makeItem({
        id: "task:human1",
        title: "Approve production deploy",
        status: "open",
        effectiveStatus: "blocked",
        holdReasons: ["human-handoff"],
        isReady: false,
        handoff: { to: "human", summary: "Confirm DNS record", host: "build-host", at: "2026-12-30T07:00:00.000Z" },
      })
      const blockedTask = makeItem({
        id: "task:block1",
        title: "Manual block issue",
        status: "blocked",
        effectiveStatus: "blocked",
        holdReasons: ["manual-block"],
        isReady: false,
      })
      const ongoingTask = makeItem({
        id: "task:ongo1",
        title: "Active coding task",
        status: "ongoing",
        effectiveStatus: "ongoing",
        isReady: false,
        claimActive: true,
        claim: {
          sessionId: "ses_live",
          claimedAt: "2026-12-30T08:00:00.000Z",
          leaseExpiresAt: "2026-12-30T12:00:00.000Z",
          attempt: 1,
        },
      })
      const openTask = makeItem({
        id: "task:open01",
        title: "Ready to claim",
        status: "open",
        effectiveStatus: "open",
        isReady: true,
      })
      const waitingTask = makeItem({
        id: "task:wait01",
        title: "Scheduled future handoff",
        status: "open",
        effectiveStatus: "waiting",
        holdReasons: ["handoff-wait"],
        isReady: false,
        handoff: {
          to: "agent",
          summary: "Resume after window",
          host: "workstation-a",
          after: "2099-01-01T12:00:00Z",
          at: "2026-12-30T07:00:00.000Z",
        },
      })
      const backlogTask = makeItem({
        id: "task:back01",
        title: "Parked backlog idea",
        status: "backlog",
        effectiveStatus: "backlog",
        isReady: false,
      })

      const all = [humanTask, blockedTask, ongoingTask, openTask, waitingTask, backlogTask]
      const defaultState = filters.readFilterStateFromUrl("", { viewportWidth: 1280 })
      const ticketsView = makeStubEl("section")
      const grid = makeStubEl("div")
      const groupActions = makeStubEl("div")
      const pager = makeStubEl("div")

      ticketsViewMod.renderTicketsGrid(ticketsView, grid, groupActions, pager, all, defaultState, {
        onSelectTask: () => {},
        onChange: () => {},
      })

      // Expanded sections: needs-human, blocked, ongoing, open (framed by external copper headers, zero nested lc-zone boxes)
      const expandedSections = grid.children.filter((c) => c.tagName === "SECTION")
      assert.deepEqual(
        expandedSections.map((s) => s.dataset.statusSection),
        ["needs-human", "blocked", "ongoing", "open"],
      )
      assert.equal(flatten(grid).filter((n) => /\blc-zone\b/.test(n.className)).length, 0, "Tasks Cards uses external copper headers without nested lc-zone double borders")
      // Folded sections: waiting (lc-rat-passive) & backlog (lc-rat-stale) collapsed by default
      const folds = grid.children.filter((c) => c.tagName === "DETAILS")
      assert.deepEqual(
        folds.map((f) => [f.dataset.statusFold, f.open]),
        [
          ["waiting", false],
          ["backlog", false],
        ],
      )
      assert.match(folds[0]!.className, /\blc-rat-passive\b/)
      assert.match(folds[1]!.className, /\blc-rat-stale\b/)

      // Searching auto-expands folded sections
      const searchState = filters.readFilterStateFromUrl("?q=window", { viewportWidth: 1280 })
      ticketsViewMod.renderTicketsGrid(ticketsView, grid, groupActions, pager, [waitingTask, backlogTask], searchState, {
        onSelectTask: () => {},
        onChange: () => {},
      })
      const searchFolds = grid.children.filter((c) => c.tagName === "DETAILS")
      assert.deepEqual(
        searchFolds.map((f) => [f.dataset.statusFold, f.open]),
        [
          ["waiting", true],
          ["backlog", true],
        ],
      )

      // Calm cue appears when all 4 expanded sections are empty while Waiting/Backlog has items
      ticketsViewMod.renderTicketsGrid(ticketsView, grid, groupActions, pager, [waitingTask, backlogTask], defaultState, {
        onSelectTask: () => {},
        onChange: () => {},
      })
      assert.match(textOf(grid), /All clear right now/)

      // Board view: 3 top lanes (Blocked with human-handoff first, Ongoing, Open) + folded Waiting/Backlog below
      const boardBar = makeStubEl("div")
      const boardLanes = makeStubEl("div")
      const boardFolds = makeStubEl("div")
      const terminalFold = makeStubEl("details")
      const terminalSummary = makeStubEl("summary")
      const terminalGrid = makeStubEl("div")
      boardMod.renderTaskBoard(
        boardBar,
        boardLanes,
        boardFolds,
        terminalFold,
        terminalSummary,
        terminalGrid,
        [blockedTask, humanTask, ongoingTask, openTask, waitingTask, backlogTask],
        defaultState,
        () => {},
      )
      assert.equal(boardLanes.children.length, 3, "board top grid must render Blocked, Ongoing, Open")
      const blockedLaneCards = flatten(boardLanes.children[0]!).filter((n) => n.tagName === "ARTICLE")
      assert.equal(blockedLaneCards[0]!.dataset.taskId, humanTask.id, "human-handoff card must sort first in Blocked lane")
      assert.equal(boardFolds.hidden, false)
      assert.deepEqual(
        boardFolds.children.map((f) => [f.dataset.statusFold, f.open]),
        [
          ["waiting", false],
          ["backlog", false],
        ],
      )
    })
  })

  it("splits Needs human from Blocked in summary strip, renders auto-hiding attention banner, and formats handoff.after + filters", async () => {
    await withStubDom(async () => {
      const elementMod = await import(new URL("../page/element.js", import.meta.url).href)
      const filters = await import(new URL("../page/filters.js", import.meta.url).href)
      const summaryMod = await import(new URL("../page/render-summary.js", import.meta.url).href)
      const ticketMod = await import(new URL("../page/render-ticket.js", import.meta.url).href)
      const drawerMod = await import(new URL("../page/render-drawer.js", import.meta.url).href)
      const plannedMod = await import(new URL("../page/render-planned.js", import.meta.url).href)

      // 1. formatHandoffAfter relative countdown + explicit local & UTC time
      const futureFmt = elementMod.formatHandoffAfter("2026-12-30T14:00:00.000Z", BASE_NOW_MS)
      assert.ok(futureFmt)
      assert.equal(futureFmt.due, false)
      assert.equal(futureFmt.short, "in 4h")
      assert.match(futureFmt.full, /2026-12-30 14:00 UTC/)
      assert.match(futureFmt.full, /local/)

      const pastFmt = elementMod.formatHandoffAfter("2026-12-30T09:00:00.000Z", BASE_NOW_MS)
      assert.ok(pastFmt)
      assert.equal(pastFmt.due, true)
      assert.equal(pastFmt.short, "Due now")

      // 2. Summary strip separates Needs human from other Blocked and wires click filtering
      const summaryEl = makeStubEl("section")
      const state = filters.readFilterStateFromUrl("", { viewportWidth: 1280 })
      const counts: TaskOverviewCounts = {
        total: 8,
        active: 7,
        terminal: 1,
        ready: 2,
        claimed: 1,
        blocked: 3,
        waiting: 1,
        staleLease: 0,
        vetoed: 0,
        batch: 0,
        humanHandoff: 2,
        agentHandoff: 1,
        handoffScheduled: 1,
        auditPlansTotal: 0,
        auditPlansHidden: 0,
        byStatus: {
          backlog: 1,
          open: 4,
          ongoing: 1,
          blocked: 1,
          resolved: 1,
          dropped: 0,
          declined: 0,
          superseded: 0,
        },
        byEffectiveStatus: { blocked: 3, ongoing: 1, open: 1, waiting: 1, backlog: 1, closed: 1 },
      }
      summaryMod.renderSummaryStrip(summaryEl, counts, state, { onChange: () => {}, onSwitchView: () => {} })
      const tiles = summaryEl.children.map((btn) => [btn.children[1]?.textContent, btn.children[0]?.textContent])
      assert.deepEqual(tiles, [
        ["Active", "7"],
        ["Needs human", "2"],
        ["Blocked", "1"],
        ["Ongoing", "1"],
        ["Open", "1"],
        ["Waiting", "1"],
        ["Backlog", "1"],
        ["Closed", "1"],
      ])
      // Click Needs human -> handoffTo="human"
      summaryEl.children[1]!.click()
      assert.equal(state.handoffTo, "human")
      assert.equal(state.effectiveStatuses.has("blocked"), true)
      assert.equal(state.excludeHumanHandoff, false)
      // Click Blocked -> excludeHumanHandoff=true
      summaryEl.children[2]!.click()
      assert.equal(state.handoffTo, "")
      assert.equal(state.effectiveStatuses.has("blocked"), true)
      assert.equal(state.excludeHumanHandoff, true)

      // 3. Attention banner hides when all 0, surfaces action buttons when non-zero
      const bannerEl = makeStubEl("section")
      let openedLive = false
      let filteredHuman = false
      let openedBackend = false
      summaryMod.renderAttentionBanner(bannerEl, {
        liveNeedsAttention: 0,
        humanHandoffCount: 0,
        parkedConflicts: 0,
        onOpenLiveAttention: () => {
          openedLive = true
        },
        onFilterNeedsHuman: () => {
          filteredHuman = true
        },
        onOpenBackend: () => {
          openedBackend = true
        },
      })
      assert.equal(bannerEl.hidden, true)

      summaryMod.renderAttentionBanner(bannerEl, {
        liveNeedsAttention: 2,
        humanHandoffCount: 1,
        parkedConflicts: 1,
        onOpenLiveAttention: () => {
          openedLive = true
        },
        onFilterNeedsHuman: () => {
          filteredHuman = true
        },
        onOpenBackend: () => {
          openedBackend = true
        },
      })
      assert.equal(bannerEl.hidden, false)
      const bannerButtons = flatten(bannerEl).filter((n) => n.tagName === "BUTTON")
      assert.equal(bannerButtons.length, 3)
      for (const btn of bannerButtons) btn.click()
      assert.equal(openedLive, true)
      assert.equal(filteredHuman, true)
      assert.equal(openedBackend, true)

      // 4. handoffTo + host filter matching (ready mode includes host-agnostic tasks; normal mode matches exact host)
      const localTask = makeItem({
        id: "task:host-local",
        title: "Local host task",
        handoff: { to: "agent", summary: "Run locally", host: "workstation-a", at: "2026-12-30T08:00:00Z" },
      })
      const remoteTask = makeItem({
        id: "task:host-remote",
        title: "Remote host task",
        handoff: { to: "human", summary: "Check remote host", host: "build-host", at: "2026-12-30T08:00:00Z" },
        effectiveStatus: "blocked",
        holdReasons: ["human-handoff"],
        isReady: false,
      })
      const agnosticTask = makeItem({
        id: "task:host-any",
        title: "Any host ready task",
        isReady: true,
      })

      const hostState = filters.readFilterStateFromUrl("?host=workstation-a", { viewportWidth: 1280 })
      assert.equal(hostState.host, "workstation-a")
      assert.deepEqual(
        filters.filterAndSortTasks([localTask, remoteTask, agnosticTask], hostState, BASE_NOW_MS).map((t: TaskOverviewItem) => t.id),
        [localTask.id],
      )
      const readyHostState = filters.readFilterStateFromUrl("?host=workstation-a&ready=1", { viewportWidth: 1280 })
      assert.deepEqual(
        filters.filterAndSortTasks([localTask, remoteTask, agnosticTask], readyHostState, BASE_NOW_MS).map((t: TaskOverviewItem) => t.id),
        [localTask.id, agnosticTask.id],
      )

      // 5. Tier-1 card chip budget <= 3 and launch pill suppressed on human-handoff & vetoed tasks
      const fakeLauncher = {
        getLauncher: () => ({ enabled: true, ides: [{ id: "opencode", available: true }] }),
        isEnabled: () => true,
        isSelected: () => false,
        toggleTask: () => {},
        openComposerWithTask: () => {},
      }
      const noisyHumanCard = ticketMod.renderTaskTicket(
        makeItem({
          id: "task:noisy-human",
          title: "Human handoff with many metadata fields",
          status: "open",
          effectiveStatus: "blocked",
          holdReasons: ["human-handoff"],
          isReady: false,
          commitsCount: 9,
          notesCount: 7,
          tags: ["t1", "t2", "t3"],
          chain: "release-train",
          handoff: {
            to: "human",
            summary: "Verify SSH key on build-host",
            host: "build-host",
            after: "2026-12-30T09:00:00Z",
            at: "2026-12-30T07:00:00Z",
          },
        }),
        { selectedTaskId: "", nowMs: BASE_NOW_MS, launcher: fakeLauncher, onSelectTask: () => {} },
      )
      const cardMetaChips = flatten(noisyHumanCard).filter((n) => /\blc-meta-chip\b/.test(n.className))
      assert.ok(cardMetaChips.length <= 3, `expected <= 3 Tier-1 chips, got ${cardMetaChips.length}`)
      assert.equal(textOf(noisyHumanCard).includes("Select to launch"), false, "human-handoff card must suppress inline Select to launch pill")
      assert.match(noisyHumanCard.className, /\blc-attn-primary\b/)

      // 6. Drawer Structured Handoff section: clickable fromSession, "Recorded in rattorney ui", and read-only CLI snooze hint
      let openedSessionId = ""
      const badgesEl = makeStubEl("div")
      const titleEl = makeStubEl("h2")
      const bodyEl = makeStubEl("div")
      const detailTask: TaskDetail = {
        ...remoteTask,
        body: "Verify service",
        handoff: {
          to: "human",
          summary: "Approve firewall rule",
          host: "build-host",
          at: "2026-12-30T07:00:00Z",
          fromSession: "ses_origin_42",
        },
        wakeUp: { after: "2026-12-31", snoozedUntil: "2027-01-02" },
        predecessors: [],
        unresolvedBlockers: [],
        blocks: [],
        verification: [],
        notes: [],
        commits: [],
        requestIds: [],
      }
      drawerMod.renderTaskDetailDrawer(badgesEl, titleEl, bodyEl, detailTask, () => {}, {}, undefined, {
        localHost: "workstation-a",
        onOpenSession: (sid: string) => {
          openedSessionId = sid
        },
      })
      const sessionBtn = flatten(bodyEl).find((n) => n.tagName === "BUTTON" && n.textContent.includes("ses_origin_42"))
      assert.ok(sessionBtn, "expected clickable From session button in drawer")
      sessionBtn.click()
      assert.equal(openedSessionId, "ses_origin_42")
      assert.match(textOf(bodyEl), /Hand back to agent/)
      assert.equal(textOf(bodyEl).includes("Supervisor"), false, "default public UI must not show Supervisor without opt-in dispatcher")
      assert.match(textOf(bodyEl), /rattorney task snooze/)

      // With opt-in dispatcher configured, Human Handover responder renders Send to <label>
      const dispatcherLauncher = {
        ...fakeLauncher,
        getLauncher: () => ({
          enabled: true,
          ides: [],
          dispatcher: { enabled: true, label: "Supervisor", sessionPattern: "supervisor" },
        }),
      }
      drawerMod.renderTaskDetailDrawer(badgesEl, titleEl, bodyEl, detailTask, () => {}, {}, dispatcherLauncher, {
        localHost: "workstation-a",
      })
      assert.match(textOf(bodyEl), /Send to Supervisor/)

      // Origin label when recorded in UI
      const uiDetailTask: TaskDetail = {
        ...detailTask,
        handoff: { ...detailTask.handoff!, fromSession: "rattorney-ui" },
      }
      drawerMod.renderTaskDetailDrawer(badgesEl, titleEl, bodyEl, uiDetailTask, () => {}, {})
      assert.match(textOf(bodyEl), /Recorded in rattorney ui/)

      // 7. Planned view renders chronological Timed handoffs and Wake-up triggers soonest first
      const plannedEl = makeStubEl("section")
      const soonHandoff = makeItem({
        id: "task:plan-soon",
        title: "Sooner handoff",
        effectiveStatus: "waiting",
        holdReasons: ["handoff-wait"],
        isReady: false,
        handoff: { to: "agent", summary: "Soon", after: "2026-12-30T11:00:00Z", at: "2026-12-30T08:00:00Z" },
      })
      const laterHandoff = makeItem({
        id: "task:plan-later",
        title: "Later handoff",
        effectiveStatus: "waiting",
        holdReasons: ["handoff-wait"],
        isReady: false,
        handoff: { to: "agent", summary: "Later", after: "2026-12-31T18:00:00Z", at: "2026-12-30T08:00:00Z" },
      })
      const wakeEarly = makeItem({
        id: "task:wake-early",
        title: "Early wake",
        status: "backlog",
        effectiveStatus: "backlog",
        isReady: false,
        wakeUp: { after: "2026-12-31" },
      })
      const wakeLate = makeItem({
        id: "task:wake-late",
        title: "Late snooze",
        status: "backlog",
        effectiveStatus: "backlog",
        isReady: false,
        wakeUp: { snoozedUntil: "2027-01-10" },
      })
      plannedMod.renderPlannedView(plannedEl, [laterHandoff, soonHandoff, wakeLate, wakeEarly], "", () => {})
      const timedPanel = flatten(plannedEl).find((n) => n.dataset.plannedSection === "timed-handoffs")
      assert.ok(timedPanel, "expected Timed handoffs section in Planned view")
      const timedCardIds = flatten(timedPanel).filter((n) => n.tagName === "ARTICLE").map((a) => a.dataset.taskId)
      assert.deepEqual(timedCardIds, [soonHandoff.id, laterHandoff.id])

      const wakePanel = flatten(plannedEl).find((n) => n.dataset.plannedSection === "wake-up")
      assert.ok(wakePanel, "expected Wake-up triggers section in Planned view")
      const wakeCardIds = flatten(wakePanel).filter((n) => n.tagName === "ARTICLE").map((a) => a.dataset.taskId)
      assert.deepEqual(wakeCardIds, [wakeEarly.id, wakeLate.id])
    })
  })

  it("gates #summary and #attention-banner off Delivery, Incidents, Memories, and Live, and badges Live with needsAttention", async () => {
    await withStubDom(async () => {
      const filters = await import(new URL("../page/filters.js", import.meta.url).href)
      const elementsMod = await import(new URL("../page/page-elements.js", import.meta.url).href)

      const makeDom = () => ({
        searchInput: makeStubEl("input"),
        updatedSelect: makeStubEl("select"),
        sortSelect: makeStubEl("select"),
        workspaceButtons: [],
        subnavEl: makeStubEl("div"),
        subnavButtons: [],
        summaryEl: makeStubEl("section"),
        attentionBanner: makeStubEl("section"),
        projectField: makeStubEl("div"),
        groupSwitcher: makeStubEl("div"),
        groupButtons: [],
        sortField: makeStubEl("div"),
        filtersToggleBtn: makeStubEl("button"),
        filterActiveCount: makeStubEl("span"),
        clearFiltersBtn: makeStubEl("button"),
        filterDrawerBody: makeStubEl("div"),
        filterPanel: makeStubEl("section"),
        chainField: makeStubEl("div"),
        tagField: makeStubEl("div"),
        modelField: makeStubEl("div"),
        hostField: makeStubEl("div"),
        updatedField: makeStubEl("div"),
        filterGroupsEl: makeStubEl("div"),
      })

      for (const nonTaskView of ["overview", "requests", "chains", "planned", "closed", "changes", "incidents", "memories"] as const) {
        const dom = makeDom()
        const st = filters.readFilterStateFromUrl(`?view=${nonTaskView}`, { viewportWidth: 1280 })
        elementsMod.syncControlInputs(dom, st)
        assert.equal(dom.summaryEl.hidden, true, `#summary must stay hidden on ${nonTaskView}`)
        assert.equal(dom.attentionBanner.hidden, true, `#attention-banner must stay hidden on ${nonTaskView}`)
        assert.equal(dom.filterPanel.hidden, nonTaskView === "overview", `#filter-panel must hide strictly on overview`)
      }

      // Default landing URL opens Overview, while explicit task filter URLs keep routing to Tickets
      assert.equal(filters.readFilterStateFromUrl("", { viewportWidth: 1280 }).view, "overview")
      assert.equal(filters.readFilterStateFromUrl("?handoffTo=human", { viewportWidth: 1280 }).view, "tickets")

      // Host selector populates All hosts + This host (<localHost>) + other host facets
      const hostSelect = makeStubEl("select")
      elementsMod.syncHostOptions(
        hostSelect,
        [
          { name: "workstation-a", count: 3 },
          { name: "build-host", count: 2 },
        ],
        "workstation-a",
        "workstation-a",
      )
      assert.deepEqual(
        hostSelect.children.map((opt) => [opt.value, opt.textContent]),
        [
          ["", "All hosts"],
          ["workstation-a", "This host (workstation-a · 3)"],
          ["build-host", "build-host (2)"],
        ],
      )
    })

    // Verify main.ts gates summary rendering to Tasks, cockpit-chrome.ts badges Live with needsAttention, and page.css clears right pull-tab gutter.
    const mainTs = readFileSync(join(PACKAGE_ROOT, "page", "main.ts"), "utf8")
    const chromeTs = readFileSync(join(PACKAGE_ROOT, "page", "cockpit-chrome.ts"), "utf8")
    const pageCss = readFileSync(join(PACKAGE_ROOT, "page", "page.css"), "utf8")
    assert.match(chromeTs, /const badgeCount = counts\.needsAttention > 0 \? counts\.needsAttention : counts\.total/)
    assert.match(mainTs, /if \(isTasksWorkspace\)[\s\S]*renderSummaryStrip/)
    assert.match(pageCss, /html:not\(\[data-embed="pane"\]\)\s+\.shell\s*\{\s*padding-inline-end:\s*calc\(var\(--space-4\)\s*\+\s*44px\)/)
  })
})
