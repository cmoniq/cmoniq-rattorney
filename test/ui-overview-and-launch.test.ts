import assert from "node:assert/strict"
import { describe, it } from "node:test"
import type { TaskDetail, TaskOverviewItem } from "../page/types.js"

const BASE_NOW_MS = Date.parse("2026-12-30T10:00:00.000Z")

interface StubNode {
  tagName: string
  id: string
  className: string
  textContent: string
  title: string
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
  readonly childElementCount: number
  appendChild(child: StubNode): StubNode
  replaceChildren(...nodes: StubNode[]): void
  setAttribute(name: string, value: string): void
  addEventListener(type: string, fn: (event?: unknown) => void): void
  click(): void
  focus(): void
}

function makeStubEl(tagName: string): StubNode {
  return {
    tagName: tagName.toUpperCase(),
    id: "",
    className: "",
    textContent: "",
    title: "",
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
      if (name === "id") this.id = value
    },
    addEventListener(type: string, fn: (event?: unknown) => void) {
      ;(this.listeners[type] ??= []).push(fn)
    },
    click() {
      for (const fn of this.listeners.click ?? []) fn({ stopPropagation() {}, preventDefault() {} })
    },
    focus() {},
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

describe("rattorney UI Overview, Launch Composer targets, and Running now <-> Live correlation (SRQ-RAT-212, SRQ-RAT-213, WF-RAT-03)", () => {
  it("renders lean Overview briefing, pool-labeled Quotapus options, card Hand back/Launch actions, and interactive/supervisor dispatch", async () => {
    await withStubDom(async () => {
      const overviewMod = await import(new URL("../page/render-overview.js", import.meta.url).href)
      const launchSecMod = await import(new URL("../page/render-launch-sections.js", import.meta.url).href)
      const launchCtrlMod = await import(new URL("../page/launch-controls.js", import.meta.url).href)
      const launchPromptMod = await import(new URL("../page/launch-prompt.js", import.meta.url).href)
      const launchFormsMod = await import(new URL("../page/render-launch-forms.js", import.meta.url).href)
      const ideLaunchMod = await import(new URL("../page/ide-launch.js", import.meta.url).href)

      const humanTask = makeItem({
        id: "task:ov-human",
        title: "Verify host reboot",
        status: "open",
        effectiveStatus: "blocked",
        holdReasons: ["human-handoff"],
        isReady: false,
        handoff: { to: "human", summary: "Reboot build-host and check port", host: "build-host", at: "2026-12-30T08:00:00.000Z" },
      })
      const readyTask = makeItem({
        id: "task:ov-ready",
        title: "Polish cockpit header",
        status: "open",
        effectiveStatus: "open",
        isReady: true,
      })
      const vetoedTask = makeItem({
        id: "task:ov-vetoed",
        title: "Held feature",
        status: "open",
        effectiveStatus: "blocked",
        holdReasons: ["vetoed"],
        veto: { at: "2026-12-30T08:00:00.000Z", reason: "Wait for review" },
        isReady: false,
      })

      const overviewEl = makeStubEl("section")
      let launchOpened = ""
      let respondOpened = ""
      overviewMod.renderOverviewView(
        overviewEl,
        {
          overview: {
            generatedAt: "2026-12-30T10:00:00.000Z",
            readOnly: true,
            includeAuditPlans: false,
            localHost: "workstation-a",
            counts: {
              total: 3,
              active: 3,
              terminal: 0,
              byStatus: { backlog: 0, open: 3, ongoing: 0, blocked: 0, resolved: 0, dropped: 0, declined: 0, superseded: 0 },
              byEffectiveStatus: { blocked: 2, ongoing: 0, open: 1, waiting: 0, backlog: 0, closed: 0 },
              ready: 1,
              claimed: 0,
              blocked: 2,
              humanHandoff: 1,
              waiting: 0,
              staleLease: 0,
              vetoed: 1,
              batch: 0,
              auditPlansHidden: 0,
              auditPlansTotal: 0,
            },
            projects: [],
            chains: [],
            tags: [],
            models: [],
            tasks: [humanTask, readyTask, vetoedTask],
            totalMatching: 3,
          },
          live: null,
          incidents: null,
          quotapus: {
            state: "online",
            baseUrl: "http://127.0.0.1:8791",
            readAt: "2026-12-30T10:00:00.000Z",
            servedModels: [],
            recommended: [
              { rank: 1, subscription: "google", label: "Google", pool: "neon", ide: "antigravity", usableShareLeft: 0.28, weekShareLeft: 0.28, fiveHourShareLeft: 0.85, fiveHourActive: true, reason: "28% left" },
              { rank: 2, subscription: "google", label: "Google", pool: "flash", ide: "antigravity", usableShareLeft: 0.58, weekShareLeft: 0.58, fiveHourShareLeft: 0.82, fiveHourActive: true, reason: "58% left" },
            ],
            excluded: [],
          },
          nowMs: BASE_NOW_MS,
        },
        {
          onSelectTask: (id: string) => { respondOpened = id },
          onLaunchTask: (t: TaskOverviewItem) => { launchOpened = t.id },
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

      const allOv = flatten(overviewEl)
      assert.equal(allOv.find((n) => n.className.includes("lc-glance-bar")), undefined, "Overview must omit redundant lc-glance-bar")
      assert.equal(allOv.filter((n) => n.className.includes("lc-zone-head")).length, 0, "Overview uses external copper heads without duplicate inner zone heads")
      assert.equal(allOv.filter((n) => n.className.includes("overview-row-disclosure")).length, 0, "Overview cards click directly to drawer without competing inline accordions")
      assert.equal(allOv.some((n) => n.attributes["aria-label"] === "Filter attention items by category"), false, "Filter strip stays hidden below 6 actionable items")
      assert.equal(allOv.filter((n) => n.className.includes("lc-kind-badge")).length, 0, "Overview distinguishes tasks and requests by physical card form, not text tags")
      const readySection = allOv.find((n) => n.dataset.overviewSection === "ready")!
      const runningSection = allOv.find((n) => n.dataset.overviewSection === "running")!
      const closedSection = allOv.find((n) => n.dataset.overviewSection === "last-closed")!
      assert.ok(flatten(readySection).some((n) => n.className.includes("lc-rat-ticket is-ready")), "Ready to start renders compact perforated mini-tickets")
      assert.ok(runningSection && !flatten(runningSection).some((n) => n.className.includes("lc-zone")), "Running now drops nested double-bordered lc-zone wrapper")
      assert.ok(closedSection && textOf(closedSection).includes("No closed tasks yet."), "Last closed renders calm empty note when no closed tasks exist")
      const copperHeads = allOv.filter((n) => n.className.includes("lc-section-head is-copper"))
      assert.deepEqual(
        copperHeads.map((n) => n.textContent),
        ["Needs your action", "Running now", "Last closed", "Ready to start"],
        "Overview frames sections with unnumbered external copper section heads",
      )
      assert.ok(allOv.some((n) => n.className.includes("lc-rat-ticket") && n.dataset.attentionKind === "human-handoff"), "Tasks render as perforated cardstock tickets")
      const footerSection = allOv.find((n) => n.dataset.overviewSection === "footer")!
      const footerText = flatten(footerSection).map((n) => n.textContent).filter(Boolean).join(" ")
      assert.match(footerText, /Other views:/)
      assert.match(footerText, /Scheduled \/ Waiting/)
      assert.equal(footerText.includes("Quotapus:"), false, "Overview footer must not duplicate the right-edge Quotapus pull-tab")
      const respondBtn = allOv.find((n) => n.dataset.action === "human-respond")
      const launchBtn = allOv.find((n) => n.dataset.action === "overview-launch")
      assert.ok(respondBtn && launchBtn)
      assert.ok(respondBtn.className.includes("lc-button-accent"), "First waiting card primary CTA carries accent emphasis")
      respondBtn.click()
      launchBtn.click()
      assert.equal(respondOpened, humanTask.id)
      assert.equal(launchOpened, readyTask.id)

      const recs = [
        { rank: 1, subscription: "google", label: "Google", pool: "neon", usableShareLeft: 0.28, weekShareLeft: 0.28, fiveHourShareLeft: 0.85, fiveHourActive: true, reason: "" },
        { rank: 2, subscription: "google", label: "Google", pool: "flash", usableShareLeft: 0.58, weekShareLeft: 0.58, fiveHourShareLeft: 0.82, fiveHourActive: true, reason: "" },
      ]
      assert.equal(launchSecMod.formatQuotaRecommendationLabel(recs[0]!, recs), "Google · neon")
      assert.equal(launchSecMod.formatQuotaRecommendationLabel(recs[1]!, recs), "Google · flash")
      assert.equal(launchSecMod.formatIdeQuotaWindowLabel(recs[0]!), "Wk 28% · 5h 85%")

      const toast = makeStubEl("div")
      const controller = ideLaunchMod.createTaskLaunchController(toast)
      controller.setLocalHost("workstation-a")
      controller.setLauncher({ enabled: true, terminal: "ghostty", ides: [{ id: "antigravity", label: "Antigravity", shortLabel: "AGY", available: true }] })

      const humanRow = launchCtrlMod.renderTaskSelectToggle(humanTask, controller, "card")
      assert.ok(humanRow && textOf(humanRow).includes("Hand back"))
      const readyRow = launchCtrlMod.renderTaskSelectToggle(readyTask, controller, "card")
      assert.ok(readyRow && textOf(readyRow).includes("Launch") && textOf(readyRow).includes("+ Queue"))
      assert.equal(launchCtrlMod.renderTaskSelectToggle(vetoedTask, controller, "card"), undefined)

      const readyDetail: TaskDetail = {
        ...readyTask,
        body: "",
        predecessors: [],
        unresolvedBlockers: [],
        blocks: [],
        verification: [],
        notes: [],
        commits: [],
        requestIds: [],
      }

      // Default (dispatcher off): zero hardcoded Supervisor button or target switcher, stays interactive.
      const defaultDrawerLaunch = launchCtrlMod.renderDrawerLaunchSection(readyDetail, controller)
      assert.ok(defaultDrawerLaunch)
      assert.equal(textOf(defaultDrawerLaunch).includes("Supervisor"), false)
      assert.equal(textOf(defaultDrawerLaunch).includes("supervisor"), false)
      assert.equal(launchFormsMod.renderTargetSwitcher(controller.getState(), controller), undefined)

      const prompt = launchPromptMod.buildCombinedPromptPreview([ideLaunchMod.toQueuedTask(humanTask)], undefined, {
        ignoreHandoff: true,
        handoverOutcome: "Rebooted build-host",
      })
      assert.match(prompt, /--ignore-handoff/)
      assert.match(prompt, /Human handover update: "Rebooted build-host"\./)

      controller.openComposer(ideLaunchMod.toQueuedTask(humanTask), {
        replaceSelection: true,
        initialHandoverSummary: "Done on build-host",
      })
      assert.equal(controller.getState().target, "interactive")
      assert.equal(controller.getState().handoverSummary, "Done on build-host")
      controller.setTarget("supervisor")
      assert.equal(controller.getState().target, "interactive")

      // Opt-in seam (ui.launch.dispatcher.enabled === true): exposes configured label, drawer button, and switcher.
      controller.setLauncher({
        enabled: true,
        terminal: "ghostty",
        ides: [{ id: "antigravity", label: "Antigravity", shortLabel: "AGY", available: true }],
        dispatcher: { enabled: true, label: "Supervisor", sessionPattern: "(?:^|[-_])supervisor(?:$|[-_])" },
      })
      const optInDrawerLaunch = launchCtrlMod.renderDrawerLaunchSection(readyDetail, controller)
      assert.ok(optInDrawerLaunch && textOf(optInDrawerLaunch).includes("Send to Supervisor…"))
      const switcher = launchFormsMod.renderTargetSwitcher(controller.getState(), controller)
      assert.ok(switcher && textOf(switcher).includes("Supervisor (autonomous)"))
      controller.openComposer(ideLaunchMod.toQueuedTask(humanTask), {
        replaceSelection: true,
        initialHandoverSummary: "Done on build-host",
      })
      assert.equal(controller.getState().target, "supervisor")
      controller.setTarget("interactive")
      assert.equal(controller.getState().target, "interactive")
    })
  })

  it("correlates Running now tasks with Live sessions across Overview, Live, and Task Detail Drawer", async () => {
    await withStubDom(async () => {
      const relationMod = await import(new URL("../page/live-task-relation.js", import.meta.url).href)
      const overviewMod = await import(new URL("../page/render-overview.js", import.meta.url).href)
      const requestsMod = await import(new URL("../page/render-requests.js", import.meta.url).href)
      const drawerMod = await import(new URL("../page/render-drawer.js", import.meta.url).href)

      const liveClaimedA = makeItem({
        id: "task:run-a",
        shortId: "t-run001",
        title: "Push task filters into CouchDB",
        status: "ongoing",
        effectiveStatus: "ongoing",
        isReady: false,
        claimActive: true,
        claim: {
          sessionId: "ses-live-shared",
          claimedAt: "2026-12-30T09:30:00.000Z",
          leaseExpiresAt: "2026-12-30T11:30:00.000Z",
          attempt: 1,
        },
        updatedAt: "2026-12-30T09:58:00.000Z",
      })
      const liveClaimedB = makeItem({
        id: "task:run-b",
        shortId: "t-run002",
        title: "Run land.before outside lock",
        status: "ongoing",
        effectiveStatus: "ongoing",
        isReady: false,
        claimActive: true,
        claim: {
          sessionId: "ses-live-shared",
          claimedAt: "2026-12-30T09:35:00.000Z",
          leaseExpiresAt: "2026-12-30T11:35:00.000Z",
          attempt: 1,
        },
        updatedAt: "2026-12-30T09:55:00.000Z",
      })
      const supervisorTask = makeItem({
        id: "task:run-sup",
        shortId: "t-sup001",
        title: "Audit root browser deps",
        status: "ongoing",
        effectiveStatus: "ongoing",
        isReady: false,
        claimActive: true,
        claim: {
          sessionId: "supervisor-run-1798624061",
          claimedAt: "2026-12-30T09:47:00.000Z",
          leaseExpiresAt: "2026-12-30T11:58:00.000Z",
          attempt: 1,
        },
        updatedAt: "2026-12-30T09:48:00.000Z",
      })

      const liveSession = {
        session: "ses-live-shared",
        ide: "claude-code",
        repoName: "demo-workspace",
        messageId: "msg:1",
        messageState: "working",
        promptPreview: "Implement rattorney improvements",
        pathsCount: 3,
        paths: ["a.ts", "b.ts", "c.ts"],
        receivedAt: "2026-12-30T09:20:00.000Z",
        updatedAt: "2026-12-30T09:59:00.000Z",
        needsAttentionCount: 0,
        workingCount: 1,
        requests: [
          {
            id: "2026-12-30T09-20-00-000Z_r1",
            messageId: "msg:1",
            session: "ses-live-shared",
            ide: "claude-code",
            repoName: "demo-workspace",
            title: "Implement high-confidence rattorney improvements",
            promptPreview: "Implement rattorney improvements",
            phase: "working" as const,
            messageState: "working",
            needsAttention: false,
            awaitingQuestions: [],
            tags: [],
            requirements: [],
            pathsCount: 3,
            paths: ["a.ts", "b.ts", "c.ts"],
            receivedAt: "2026-12-30T09:20:00.000Z",
            updatedAt: "2026-12-30T09:59:00.000Z",
          },
        ],
      }

      // Without configured dispatcher, personal supervisor session ids render neutrally as off-live External sessions.
      const defaultCorr = relationMod.correlateRunningWithLive(
        [liveClaimedA, liveClaimedB, supervisorTask],
        [liveSession],
        BASE_NOW_MS,
        2 * 60 * 60_000,
      )
      assert.equal(defaultCorr.externalOngoingTasks.length, 1)
      assert.equal(defaultCorr.externalOngoingTasks[0]!.kind, "off-live")
      assert.equal(defaultCorr.externalOngoingTasks[0]!.label, "External session")

      const configuredDispatcher = {
        enabled: true,
        label: "Supervisor",
        sessionPattern: "(?:^|[-_])supervisor(?:$|[-_])",
      }
      const corr = relationMod.correlateRunningWithLive(
        [liveClaimedA, liveClaimedB, supervisorTask],
        [liveSession],
        BASE_NOW_MS,
        2 * 60 * 60_000,
        configuredDispatcher,
      )
      assert.equal(corr.liveSessions.length, 1)
      assert.deepEqual(
        corr.liveSessions[0]!.claimedTasks.map((t: TaskOverviewItem) => t.shortId),
        ["t-run001", "t-run002"],
      )
      assert.equal(corr.externalOngoingTasks.length, 1)
      assert.equal(corr.externalOngoingTasks[0]!.kind, "supervisor")
      assert.equal(corr.externalOngoingTasks[0]!.label, "Supervisor")

      const overviewEl = makeStubEl("section")
      let jumpedLiveSession = ""
      let selectedTaskId = ""
      overviewMod.renderOverviewView(
        overviewEl,
        {
          overview: {
            generatedAt: "2026-12-30T10:00:00.000Z",
            readOnly: true,
            includeAuditPlans: false,
            counts: {
              total: 3,
              active: 3,
              terminal: 0,
              byStatus: { backlog: 0, open: 0, ongoing: 3, blocked: 0, resolved: 0, dropped: 0, declined: 0, superseded: 0 },
              byEffectiveStatus: { blocked: 0, ongoing: 3, open: 0, waiting: 0, backlog: 0, closed: 0 },
              ready: 0,
              claimed: 3,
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
            tasks: [liveClaimedA, liveClaimedB, supervisorTask],
            totalMatching: 3,
            launcher: { enabled: true, ides: [], dispatcher: configuredDispatcher },
          },
          live: {
            generatedAt: "2026-12-30T10:00:00.000Z",
            readOnly: true,
            digest: "d1",
            counts: {
              sessions: 1,
              total: 1,
              needsAttention: 0,
              byPhase: { reading: 0, working: 1, question: 0, blocked: 0, unvalidated: 0, "judgement-needed": 0, validated: 0 },
            },
            sessions: [liveSession],
            requests: liveSession.requests,
          },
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
          onOpenLiveSession: (sid: string) => { jumpedLiveSession = sid },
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

      const runPanel = flatten(overviewEl).find((n) => n.dataset.overviewSection === "running")
      assert.ok(runPanel)
      assert.match(textOf(runPanel), /2 tasks/)
      assert.match(textOf(runPanel), /t-run001/)
      assert.match(textOf(runPanel), /Supervisor/)
      assert.match(textOf(runPanel), /t-sup001/)
      flatten(runPanel).find((n) => n.dataset.action === "open-in-live")!.click()
      assert.equal(jumpedLiveSession, "ses-live-shared")
      flatten(runPanel).find((n) => n.dataset.taskId === supervisorTask.id)!.children[0]!.children[0]!.click()
      assert.equal(selectedTaskId, supervisorTask.id)

      const liveEl = makeStubEl("section")
      requestsMod.renderLiveRequestsView(
        liveEl,
        {
          generatedAt: "2026-12-30T10:00:00.000Z",
          readOnly: true,
          digest: "d1",
          counts: {
            sessions: 1,
            total: 1,
            needsAttention: 0,
            byPhase: { reading: 0, working: 1, question: 0, blocked: 0, unvalidated: 0, "judgement-needed": 0, validated: 0 },
          },
          sessions: [liveSession],
          requests: liveSession.requests,
        },
        "all",
        "",
        "",
        "live",
        {},
        false,
        null,
        {
          onFilterChange: () => {},
          onSessionChange: () => {},
          onSelectRequest: () => {},
          onLoadSession: () => {},
          onSelectTask: () => {},
          onRetry: () => {},
        },
        BASE_NOW_MS,
        [liveClaimedA, liveClaimedB, supervisorTask],
        configuredDispatcher,
      )
      const activeLiveSec = flatten(liveEl).find((n) => n.dataset.liveSection === "active-sessions")
      const extLiveSec = flatten(liveEl).find((n) => n.dataset.liveSection === "external-running")
      assert.ok(activeLiveSec && textOf(activeLiveSec).includes("t-run001") && textOf(activeLiveSec).includes("t-run002"))
      assert.ok(extLiveSec && textOf(extLiveSec).includes("t-sup001") && textOf(extLiveSec).includes("Supervisor"))

      const badgesEl = makeStubEl("div")
      const titleEl = makeStubEl("h2")
      const bodyEl = makeStubEl("div")
      let drawerOpenedSession = ""
      let drawerViewedLive = ""
      const detailTask: TaskDetail = {
        ...liveClaimedA,
        body: "Task details",
        predecessors: [],
        unresolvedBlockers: [],
        blocks: [],
        verification: [],
        notes: [],
        commits: [],
        requestIds: [],
      }
      drawerMod.renderTaskDetailDrawer(badgesEl, titleEl, bodyEl, detailTask, () => {}, {}, undefined, {
        liveSession,
        onOpenSession: (sid: string) => { drawerOpenedSession = sid },
        onViewInLive: (sid: string) => { drawerViewedLive = sid },
      })
      assert.match(textOf(bodyEl), /Live · Working/)
      flatten(bodyEl).find((n) => n.dataset.action === "claim-open-session")!.click()
      flatten(bodyEl).find((n) => n.dataset.action === "claim-view-live")!.click()
      assert.equal(drawerOpenedSession, "ses-live-shared")
      assert.equal(drawerViewedLive, "ses-live-shared")
    })
  })

  it("folds stale/dead live requests in Overview Needs you now, aligns Overview tab badges, and reports staleNeedsAttention (SRQ-RAT-212, SRQ-RAT-218, WF-RAT-01)", async () => {
    await withStubDom(async () => {
      const needsMod = await import(new URL("../page/render-overview-needs.js", import.meta.url).href)
      const staleMod = await import(new URL("../page/render-overview-stale.js", import.meta.url).href)
      const overviewMod = await import(new URL("../page/render-overview.js", import.meta.url).href)
      const chromeMod = await import(new URL("../page/cockpit-chrome.js", import.meta.url).href)

      const mkReq = (id: string, session: string, title: string, staleSignals?: string[]) => ({
        id,
        messageId: `msg:${id}`,
        session,
        ide: "claude-code",
        repoName: "demo",
        title,
        promptPreview: title,
        phase: "question" as const,
        messageState: "question",
        needsAttention: true,
        awaitingQuestions: ["Which option?"],
        ...(staleSignals ? { staleSignals } : {}),
        tags: [],
        requirements: [],
        pathsCount: 0,
        paths: [],
        receivedAt: "2026-12-30T09:50:00.000Z",
        updatedAt: "2026-12-30T09:55:00.000Z",
      })

      const activeRunning = mkReq("req-active-1", "ses-active", "Live running question")
      const idleOnlyLive = mkReq("req-idle-only", "ses-idle", "Running overnight question", ["idle-over-24h"])
      const deadProcess = mkReq("req-dead-proc", "ses-dead-1", "Stopped terminal question", ["process-not-running"])
      const closedTask = mkReq("req-dead-task", "ses-dead-2", "Closed task question", ["linked-task-closed"])
      const reclaimedTask = mkReq("req-dead-reclaimed", "ses-dead-3", "Reclaimed task question", ["linked-task-reclaimed"])
      const missingWt = mkReq("req-dead-wt", "ses-dead-4", "Gone worktree question", ["worktree-missing"])

      const part = staleMod.partitionOverviewLiveRequests(
        [activeRunning, idleOnlyLive, deadProcess, closedTask, reclaimedTask, missingWt],
        BASE_NOW_MS,
      )
      assert.deepEqual(part.active.map((r: { id: string }) => r.id), ["req-active-1", "req-idle-only"])
      assert.deepEqual(
        part.stale.map((r: { id: string }) => r.id),
        ["req-dead-proc", "req-dead-task", "req-dead-reclaimed", "req-dead-wt"],
      )

      const baseCallbacks = {
        onSelectTask: () => {}, onLaunchTask: () => {}, onHandBackTask: () => {}, onSelectLiveRequest: () => {},
        onResumeSession: () => {}, onSelectIncident: () => {}, onOpenLiveAttention: () => {},
        onOpenTasksFilter: () => {}, onOpenBackend: () => {},
      }

      // 1 active + 2 stale: red Needs your action badge counts ONLY active (1), stale fold sits under Optional cleanup
      const mixed = needsMod.renderOverviewNeedsSection({
        tasks: [], liveRequests: [activeRunning, deadProcess, closedTask], incidents: [],
        parkedConflictsCount: 0, conflicts: [], nowMs: BASE_NOW_MS, callbacks: baseCallbacks,
      })
      assert.equal(mixed.className, "overview-needs-stack")
      assert.equal(mixed.children.length, 2, "primary group and optional cleanup group must be direct siblings")
      const primaryGroup = mixed.children[0]!
      const staleGroup = mixed.children[1]!
      assert.equal(flatten(primaryGroup).find((n) => n.className.includes("lc-section-head"))?.textContent, "Needs your action")
      assert.equal(flatten(staleGroup).find((n) => n.className.includes("lc-section-head"))?.textContent, "Optional cleanup")
      const staleFold = staleGroup.children[1]!
      assert.ok(flatten(primaryGroup).some((n) => n.className.includes("lc-rat-speech")) && staleFold.className.includes("lc-rat-stale"))
      assert.equal(staleFold.open, false)
      assert.equal(flatten(primaryGroup).find((n) => n.className === "lc-count")?.textContent, "1")
      assert.equal(flatten(primaryGroup).filter((n) => n.dataset.attentionKind === "live").length, 1)
      assert.equal(flatten(staleFold).filter((n) => n.dataset.attentionKind === "live-stale").length, 2)

      // 0 active + 2 stale: calm all-clear card above collapsed stale fold-card (zero red Needs your action zone)
      const staleOnly = needsMod.renderOverviewNeedsSection({
        tasks: [], liveRequests: [deadProcess, closedTask], incidents: [],
        parkedConflictsCount: 0, conflicts: [], nowMs: BASE_NOW_MS, callbacks: baseCallbacks,
      })
      assert.equal(staleOnly.className, "overview-needs-stack")
      assert.ok(flatten(staleOnly.children[0]!).some((n) => n.className.includes("overview-calm-note")))
      const staleOnlyFold = staleOnly.children[1]!.children[1]!
      assert.ok(staleOnlyFold.className.includes("overview-stale-fold") && staleOnlyFold.open === false)

      // Overview tab badge math excludes passive ongoing-blocked tasks from active count
      const passiveBlockedTask = makeItem({
        id: "task:passive-blk", title: "Deploy after upstream", status: "open", effectiveStatus: "blocked",
        holdReasons: ["blocked-predecessor"], isReady: false,
        predecessors: [{ id: "task:up-1", shortId: "t-up0001", title: "Upstream", status: "ongoing", effectiveStatus: "ongoing" }],
      })
      const passiveExcluded = overviewMod.computeOverviewAttentionCounts({
        overview: {
          generatedAt: "2026-12-30T10:00:00.000Z", readOnly: true, includeAuditPlans: false,
          counts: { total: 1, active: 1, terminal: 0, byStatus: { backlog: 0, open: 1, ongoing: 0, blocked: 0, resolved: 0, dropped: 0, declined: 0, superseded: 0 }, byEffectiveStatus: { blocked: 1, ongoing: 0, open: 0, waiting: 0, backlog: 0, closed: 0 }, ready: 0, claimed: 0, blocked: 1, humanHandoff: 0, waiting: 0, staleLease: 0, vetoed: 0, batch: 0, auditPlansHidden: 0, auditPlansTotal: 0 },
          projects: [], chains: [], tags: [], models: [], tasks: [passiveBlockedTask], totalMatching: 1,
        },
        liveNeedsAttention: 0, activeIncidents: 0,
      })
      assert.deepEqual(passiveExcluded, { active: 0, stale: 0 })

      // Overview tab badge math & tone alignment
      const badgeEl = makeStubEl("span")
      const mixedCounts = overviewMod.computeOverviewAttentionCounts({
        overview: null, liveNeedsAttention: 3, liveStaleNeedsAttention: 2, activeIncidents: 0,
      })
      assert.deepEqual(mixedCounts, { active: 1, stale: 2 })
      chromeMod.syncOverviewNavBadge(badgeEl, mixedCounts.active, mixedCounts.stale)
      assert.equal(badgeEl.hidden, false)
      assert.equal(badgeEl.textContent, "1")
      assert.equal(badgeEl.dataset.tone, "bad")
      assert.match(badgeEl.title, /2 stale\/not-running/)

      const staleOnlyCounts = overviewMod.computeOverviewAttentionCounts({
        overview: null, liveNeedsAttention: 2, liveStaleNeedsAttention: 2, activeIncidents: 0,
      })
      assert.deepEqual(staleOnlyCounts, { active: 0, stale: 2 })
      chromeMod.syncOverviewNavBadge(badgeEl, staleOnlyCounts.active, staleOnlyCounts.stale)
      assert.equal(badgeEl.hidden, false)
      assert.equal(badgeEl.textContent, "2")
      assert.equal(badgeEl.dataset.tone, "warn")

      chromeMod.syncOverviewNavBadge(badgeEl, 0, 0)
      assert.equal(badgeEl.hidden, true)
    })

    // End-to-end GET /api/requests reports counts.staleNeedsAttention for dead-session requests only
    const { RECORD_SCHEMA_VERSION } = await import("../src/core/model.js")
    const { REQUEST_OPEN, STATE_QUESTION } = await import("../src/core/states.js")
    const { MemoryStore } = await import("../src/store/memory.js")
    const { startRattorneyUiServer } = await import("../src/ui/server.js")

    const store = new MemoryStore()
    await store.init()
    await store.putMessage({
      schemaVersion: RECORD_SCHEMA_VERSION,
      type: "message",
      id: "msg:2026-12-30T09-40-00-000Z:ses-dead-srv",
      session: "ses-dead-srv",
      stamp: "2026-12-30T09-40-00-000Z",
      ide: "opencode",
      repo: "/nonexistent/demo/.worktrees/gone-wt",
      received: "2026-12-30T09:40:00.000Z",
      updatedAt: "2026-12-30T09:45:00.000Z",
      state: STATE_QUESTION,
      prompt: "Dead prompt",
      requests: [{ id: "2026-12-30T09-40-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Dead req" }, awaiting: ["?"] }],
    })
    await store.putMessage({
      schemaVersion: RECORD_SCHEMA_VERSION,
      type: "message",
      id: "msg:2026-12-30T09-55-00-000Z:ses-alive-srv",
      session: "ses-alive-srv",
      stamp: "2026-12-30T09-55-00-000Z",
      ide: "opencode",
      repo: "/tmp",
      received: "2026-12-30T09:55:00.000Z",
      updatedAt: "2026-12-30T09:58:00.000Z",
      state: STATE_QUESTION,
      prompt: "Alive prompt",
      requests: [{ id: "2026-12-30T09-55-00-000Z_r1", state: REQUEST_OPEN, reading: { title: "Alive req" }, awaiting: ["?"] }],
    })

    const server = await startRattorneyUiServer({
      store,
      host: "127.0.0.1",
      port: 0,
      now: () => BASE_NOW_MS,
      liveSessionDeps: {
        platform: "linux",
        env: { DISPLAY: ":0", PATH: "/usr/bin" },
        findBinary: (cmd) => `/usr/bin/${cmd}`,
        readProcess: () => null,
        execCommand: async (binary) => {
          if (binary.endsWith("/opencode")) {
            return { ok: true, exitCode: 0, stdout: JSON.stringify([{ id: "ses-alive-srv", status: "idle" }]), stderr: "" }
          }
          if (binary.endsWith("/claude")) return { ok: true, exitCode: 0, stdout: "[]", stderr: "" }
          return { ok: true, exitCode: 0, stdout: "", stderr: "" }
        },
      },
    })
    try {
      const payload = (await (await fetch(`${server.url}api/requests`)).json()) as {
        counts: { needsAttention: number; staleNeedsAttention?: number }
      }
      assert.equal(payload.counts.needsAttention, 2)
      assert.equal(payload.counts.staleNeedsAttention, 1)
    } finally {
      await server.close()
    }
  })
})
