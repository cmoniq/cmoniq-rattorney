import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import test, { after } from "node:test"
import { compileRizzplay, type Rizzplay } from "@cmoniq/cmoniq-rizzler"
import {
  DEFAULT_FEATURES,
  FEATURE_KEYS,
  MemoryStore,
  RequestContractEngine,
  compileRattorneySkills,
  loadRattorneyRizzdeck,
  mergeFeatures,
  rattorneyRizzdeckContext,
  type AttorneyConfig,
  type FeatureKey,
  type FeaturesConfig,
} from "../src/index.js"

/**
 * The skills of rattorney, compiled from its rizzdeck for every combination that matters.
 *
 * A feature that is off leaves no skill and no line behind: an agent never reads an instruction
 * for a command that refuses it. The storage, the offline cache, the surface of the IDE and the
 * tools of the machine change what the skills say, and nothing personal is ever in them.
 *
 * Proves TST-RAT-155 — the system requirements whose proof this suite carries.
 */

const deck = loadRattorneyRizzdeck()

type Backend = AttorneyConfig["store"]["backend"]
type Ide = "opencode" | "claude-code" | "antigravity"

/** The home of the tests: the wiring of the machine of the developer is never read. */
const HOME = mkdtempSync(join(tmpdir(), "rattorney-skills-deck-"))
after(() => rmSync(HOME, { recursive: true, force: true }))

interface Combination {
  readonly features?: Partial<FeaturesConfig>
  readonly backend?: Backend
  readonly offline?: boolean
  readonly tools?: Record<string, unknown>
  readonly ide?: Ide
  /** The environment of the machine; the wiring of the IDE is read from it. */
  readonly env?: NodeJS.ProcessEnv
}

const ALL_ON: FeaturesConfig = {
  ...DEFAULT_FEATURES,
  commitFormat: true,
  worktrees: true,
  pipelineWait: true,
  documentationWarning: true,
}

/** The environment of an IDE that is wired to the MCP server of rattorney. */
function wiredEnv(ide: Ide): { readonly env: NodeJS.ProcessEnv; readonly cleanup: () => void } {
  const home = mkdtempSync(join(tmpdir(), "rattorney-skills-wired-"))
  const file = ide === "antigravity" ? join(home, ".gemini", "config", "mcp_config.json") : join(home, ".claude.json")
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, JSON.stringify({ mcpServers: { rattorney: { command: "rattorney" } } }), "utf8")
  return { env: { HOME: home }, cleanup: () => rmSync(home, { recursive: true, force: true }) }
}

/** The text of every skill a combination compiles to, and the ids of the skills. */
function compile(combination: Combination = {}) {
  const features = { ...ALL_ON, ...combination.features }
  const config = {
    store: { backend: combination.backend ?? "local", ...(combination.offline ? { offline_cache: true } : {}) },
  } as Pick<AttorneyConfig, "store"> as AttorneyConfig
  const files = compileRattorneySkills(
    deck,
    {
      config,
      features,
      tools: combination.tools ?? { reqcoon: {}, quotapus: {} },
      env: combination.env ?? { HOME: HOME },
    },
    combination.ide,
  )
  return { files, text: files.map((file) => file.content).join("\n"), ids: files.map((file) => file.skillId) }
}

/** The words of a feature: none of them may be in a skill while the feature is off. */
const FEATURE_MARKERS: Readonly<Record<FeatureKey, readonly string[]>> = {
  requests: ["rattorney request", "read_request", "validate_request", "use-request-contract", "Precise changes"],
  tasks: ["rattorney task", "manage-tasks", "list_tasks", "claim_task", "Link the task"],
  incidents: ["rattorney incident", "manage-incidents", "report_incident"],
  memories: ["rattorney memory", "memorize-information", "remember-information", "add_memory", "search_memories"],
  reqcoonLookup: ["registered requirements"],
  commitGate: ["rattorney commit", "rattorney hook", "commit-approval", "pre-commit", "--no-verify"],
  commitFormat: ["commit-format.json", "header"],
  worktrees: ["rattorney worktree", "rattorney land", "worktree-and-land", ".worktreeinclude"],
  pipelineWait: ["pipeline.json", "pipelineWait"],
  documentationWarning: [".rattorney/documentation.json", "The warning about a missing documentation"],
  // The skills teach nothing about the sources of the fields of a message.
  promptProvenance: [],
}

/**
 * The features that need another feature: `commitFormat` runs only with `commitGate`, and the
 * wait for the pipeline runs only with the landing it belongs to.
 */
function withDependents(feature: FeatureKey): Partial<FeaturesConfig> {
  if (feature === "commitGate") return { commitGate: false, commitFormat: false }
  if (feature === "worktrees") return { worktrees: false, pipelineWait: false }
  if (feature === "commitFormat") return { commitFormat: false, documentationWarning: false }
  if (feature === "documentationWarning") return { documentationWarning: false, commitFormat: false }
  return { [feature]: false }
}

test("the deck holds one single-workflow skill per feature and the skill of the tool", () => {
  assert.deepEqual(
    deck.skills.map((skill) => skill.id),
    [
      "use-rattorney", "use-request-contract", "commit-approval", "worktree-and-land",
      "manage-tasks", "manage-incidents", "memorize-information", "remember-information",
      "install-rattorney",
    ],
  )
})

test("the compiled clarification example resolves the question and links the successor", async () => {
  const skill = compile().files.find(file => file.skillId === "use-request-contract")!
  const example = skill.content.match(/```json\s+([^`]*"continues"[^`]+)```/)
  assert.ok(example, "missing JSON example for a follow-up reading")

  const engine = new RequestContractEngine(new MemoryStore())
  const session = "clarification"
  await engine.recordPrompt({ session, prompt: "Raise the timeout." })
  const reading = await engine.recordReading({
    session,
    requests: [{ title: "Raise the timeout", "requested-action": "Raise the timeout", "expected-result": "Timeout raised", ambiguity: { text: "Which timeout?", verdict: "blocking" } }],
  })
  const requestId = reading.raisedIds![0]
  await engine.recordQuestion({ session, requestId, question: "Which timeout?" })
  await engine.recordPrompt({ session, prompt: "Server, 30 seconds." })
  const payload = JSON.parse(example[1].replaceAll("<request-id>", requestId))
  const result = await engine.recordReading({ session, ...payload })
  assert.ok(result.ok, result.message)
  const thread = await engine.viewThread(requestId)
  assert.equal(thread[0].request.questions?.[0].resolution, "answered")
  assert.equal(thread[0].request.decision?.kind, "superseded")
  assert.equal(thread[1].request.continues, requestId)
})

test("compiled guidance separates JSON input from output and explains landing cleanup", () => {
  const { files } = compile()
  const content = (id: string) => files.find(file => file.skillId === id)!.content
  assert.match(content("use-rattorney"), /--json.*--as-json/)
  assert.match(content("use-request-contract"), /--json` takes the reading as input/)
  const land = content("worktree-and-land")
  for (const flag of ["--keep-worktree", "--finish", "session/<slug>"]) assert.ok(land.includes(flag), flag)
  assert.match(land, /removes the worktree and deletes\s+its branch/)
})

test("the defaults of the deck are the defaults of the features of rattorney", () => {
  assert.deepEqual((deck.configDefaults as { features: FeaturesConfig }).features, { ...DEFAULT_FEATURES })
})

test("every feature that is on carries its words, and with every feature on all nine skills are compiled", () => {
  const { text, ids } = compile({ ide: "opencode" })
  assert.equal(ids.length, 9)
  for (const feature of FEATURE_KEYS) {
    for (const marker of FEATURE_MARKERS[feature]) {
      assert.ok(text.includes(marker), `"${marker}" is missing while ${feature} is on`)
    }
  }
})

test("with any single feature off, no skill says a word of it across every IDE", () => {
  for (const feature of FEATURE_KEYS) {
    for (const ide of [undefined, "opencode", "claude-code", "antigravity"] as const) {
      const { text } = compile({ features: withDependents(feature), ...(ide ? { ide } : {}) })
      for (const marker of FEATURE_MARKERS[feature]) {
        assert.ok(!text.includes(marker), `"${marker}" is still there with ${feature} off (${ide ?? "no IDE"})`)
      }
    }
  }
})

test("with every feature off only the always-available tool skills are left", () => {
  const off = Object.fromEntries(FEATURE_KEYS.map((key) => [key, false])) as unknown as FeaturesConfig
  const { ids, text } = compile({ features: off })
  assert.deepEqual(ids, ["use-rattorney", "install-rattorney"])
  assert.ok(!text.includes("The skills of this tool"), "an empty index of the skills is left out")
})

test("the commit approval without requests is the approval of the paths, not a validation", () => {
  const { text } = compile({ features: { requests: false } })
  assert.match(text, /rattorney commit approve -- <paths\.\.\.>/)
  assert.ok(!text.includes("validation"), "a validation is a step of the request contract")
})

test("the validation is the approval of the commit only while the commit gate is on", () => {
  assert.match(compile().text, /\[!IMPORTANT\][\s\S]*The validation is the approval of the commit/)
  assert.ok(!compile({ features: { commitGate: false, commitFormat: false } }).text.includes("approval of the commit"))
})

test("each store says where the records live, and a local store never names CouchDB or a network", () => {
  const local = compile({ backend: "local" }).text
  assert.match(local, /local database of this machine/)
  assert.ok(!local.includes("CouchDB"))
  assert.ok(!local.includes("HTTP service"))
  assert.ok(!local.includes("rattorney sync"))

  const couchdb = compile({ backend: "couchdb" }).text
  assert.match(couchdb, /CouchDB database/)
  assert.ok(!couchdb.includes("local database of this machine"))

  const remote = compile({ backend: "remote" }).text
  assert.match(remote, /HTTP service of the board/)
  assert.match(remote, /fails closed/)
  assert.ok(!remote.includes("rattorney sync"), "without the offline cache there is nothing to replay")
})

test("the offline cache brings the shared work-item replay and local SQLite landing guidance without --local", () => {
  const { text } = compile({ backend: "remote", offline: true })
  assert.match(text, /rattorney sync/)
  assert.match(text, /local outbox/)
  assert.match(text, /rattorney worktree create <next-branch> --from <current-branch>/)
  assert.ok(!text.includes("rattorney land --local"))
  assert.ok(!text.includes("fails closed"))
})

test("an IDE without the tools of rattorney is never told to call one", () => {
  const cli = compile({ ide: "claude-code" }).text
  for (const tool of ["read_request", "list_tasks", "report_incident", "add_memory", "search_memories", "agent tools"]) {
    assert.ok(!cli.includes(tool), `Claude Code reads "${tool}"`)
  }
  const opencode = compile({ ide: "opencode" }).text
  for (const tool of ["read_request", "list_tasks", "report_incident", "add_memory", "search_memories"]) {
    assert.ok(opencode.includes(tool), `OpenCode misses "${tool}"`)
  }
  assert.ok(!opencode.includes("conversationId"), "only Antigravity passes its conversation")
})

test("an Antigravity that is wired to the MCP server of rattorney is told to call its tools", () => {
  const wired = wiredEnv("antigravity")
  try {
    const { text } = compile({ ide: "antigravity", env: wired.env })
    assert.ok(text.includes("claim_task"), "Antigravity misses the tool of the tasks")
    assert.match(text, /session: "<conversationId>"/)
  } finally {
    wired.cleanup()
  }
})

test("an Antigravity that is not wired to the MCP server of rattorney is told the commands only", () => {
  const { text } = compile({ ide: "antigravity" })
  assert.ok(!text.includes("claim_task"), "Antigravity is told a tool it does not have")
  assert.ok(text.includes("rattorney task claim"), "Antigravity misses the command of the tasks")
})

test("a Claude Code that is wired to the MCP server of rattorney is told to call its tools", () => {
  const wired = wiredEnv("claude-code")
  try {
    const { text } = compile({ ide: "claude-code", env: wired.env })
    assert.ok(text.includes("claim_task"), "Claude Code misses the tool of the tasks")
  } finally {
    wired.cleanup()
  }
})

test("the requirement lookup and the batch tasks follow the tools of the machine", () => {
  const without = compile({ tools: {} }).text
  assert.ok(!without.includes("registered requirements"), "no lookup without reqcoon")
  assert.ok(!without.includes("Batch tasks"), "no batch tasks without quotapus")
  const disabled = compile({ tools: { reqcoon: { enabled: false }, quotapus: { enabled: false } } }).text
  assert.ok(!disabled.includes("registered requirements"))
  assert.ok(!disabled.includes("Batch tasks"))
  const withTools = compile().text
  assert.match(withTools, /registered requirements/)
  assert.match(withTools, /Batch tasks/)
})

test("the reminders take their place in the skill of their feature", () => {
  const { text } = compile()
  for (const title of ["Precise changes", "Task management", "Memorization", "Linked worktree and safe landing"]) {
    assert.match(text, new RegExp(`\\*\\*${title}\\*\\*:`), `the fallback of "${title}" is missing`)
  }
  assert.ok(!text.includes("**The commit header**"), "the hook owns header validation")
  assert.ok(!rizzplayOf(ALL_ON).conditionalInstructions.some(item => item.id === "rattorney-commit-header"))
})

test("the skills name nothing personal: no person, no repository path, no private syntax", () => {
  const forbidden = [/simon/i, /02_configs/, /07_agents_docs/, /08_devOps_projects/, /\bD62\b/, /land_branch\.sh/, /ich-bin/]
  for (const [file, text] of Object.entries(deck.files)) {
    for (const pattern of forbidden) assert.ok(!pattern.test(text), `${file} names ${pattern}`)
  }
  for (const pattern of forbidden) assert.ok(!pattern.test(JSON.stringify({ ...deck, files: {}, source: "" })), `rizzdeck.json names ${pattern}`)
})

test("the same deck compiles to the rizzplay that rizzstructions paces", () => {
  const context = rattorneyRizzdeckContext({ config: { store: { backend: "local" } } as AttorneyConfig, features: ALL_ON, tools: {}, ide: "opencode", env: { HOME: HOME } })
  const rizzplay = compileRizzplay(deck, context) as unknown as { prompts?: unknown[] }
  assert.ok(rizzplay !== null && typeof rizzplay === "object")
})

/**
 * The triggers that offer the command of rattorney instead of the git command they replace
 * (SRQ-RAT-168).
 */
const RESOLVING_TRIGGERS: readonly {
  readonly id: string
  readonly command: string
  readonly resolves: string
}[] = [
  { id: "rattorney-land-instead-of-merge", command: "git merge origin/main", resolves: "rattorney land" },
  { id: "rattorney-land-instead-of-merge", command: "git push origin feature/x", resolves: "rattorney land" },
  { id: "rattorney-primary-realign-instead-of-reset", command: "git reset --hard origin/main", resolves: "rattorney primary realign" },
  { id: "rattorney-primary-realign-instead-of-reset", command: "cd repo && git reset -q --hard origin/main", resolves: "rattorney primary realign" },
  { id: "rattorney-worktree-instead-of-git-worktree", command: "git worktree list", resolves: "rattorney worktree list" },
  { id: "rattorney-worktree-instead-of-git-worktree", command: "git worktree add ../wt feature/x", resolves: "rattorney worktree create" },
]

/** The rizzplay of the deck, compiled for the features of the machine. */
function rizzplayOf(features: FeaturesConfig): Rizzplay {
  const context = rattorneyRizzdeckContext({
    config: { store: { backend: "local" } } as AttorneyConfig,
    features,
    tools: {},
    ide: "opencode",
    env: { HOME: HOME },
  })
  return compileRizzplay(deck, context)
}

/** Every name a predicate of the deck asks for, wherever it stands in the deck. */
function collectConditionNames(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) collectConditionNames(item, into)
    return
  }
  if (!value || typeof value !== "object") return
  const record = value as Record<string, unknown>
  const named = record["condition"]
  if (named && typeof named === "object") {
    const name = (named as { name?: unknown }).name
    if (typeof name === "string") into.add(name)
  }
  for (const item of Object.values(record)) collectConditionNames(item, into)
}

test("every trigger of the worktrees brings the command that resolves it", () => {
  const rizzplay = rizzplayOf(ALL_ON)
  for (const { id, command, resolves } of RESOLVING_TRIGGERS) {
    const instruction = rizzplay.conditionalInstructions.find((entry) => entry.id === id)
    assert.ok(instruction !== undefined, `${id} is no instruction of the deck`)
    const pattern = instruction.trigger?.when?.commandMatches
    assert.ok(pattern !== undefined, `${id} has no command trigger`)
    assert.ok(new RegExp(pattern, "i").test(command), `"${command}" does not match "${pattern}"`)
    const text = [
      instruction.forms.full,
      instruction.forms.brief,
      instruction.forms.nudge,
      instruction.trigger?.followUpAction ?? "",
    ].join("\n")
    assert.ok(text.includes(resolves), `${id} does not bring ${resolves}`)
  }
})

test("worktree-and-land triggers on rattorney land and rattorney worktree create, not on other worktree subcommands", () => {
  const play = rizzplayOf(ALL_ON)
  const guide = play.skills.find((item) => item.id === "worktree-and-land")
  assert.ok(guide !== undefined, "worktree-and-land is missing from the rizzplay")
  const matches = (command: string) =>
    guide.triggers.some((trigger) => trigger.commandMatches && new RegExp(trigger.commandMatches, "i").test(command))

  for (const command of [
    "rattorney land",
    "rattorney land --dry-run --json",
    "cd /repo && rattorney land --finish",
    "rattorney worktree create feat/demo",
    "cd /repo && rattorney worktree create feat/demo --from main",
    "git checkout -b feat/demo",
    "git push origin feat/demo",
  ]) {
    assert.equal(matches(command), true, `"${command}" should trigger worktree-and-land`)
  }
  for (const command of [
    "rattorney worktree list",
    "rattorney worktree clean --apply",
    "rattorney worktree bootstrap",
    "rattorney landing",
    "rattorney worktree created",
  ]) {
    assert.equal(matches(command), false, `"${command}" should not trigger worktree-and-land`)
  }
})

test("inspection, merge recovery and unstaging do not trigger landing or realignment", () => {
  const play = rizzplayOf(ALL_ON)
  const triggers = play.conditionalInstructions.filter(item => RESOLVING_TRIGGERS.some(t => t.id === item.id))
  const guide = play.skills.find(item => item.id === "worktree-and-land")!
  for (const command of [
    "git merge-base HEAD main", "git merge --abort", "git merge --continue", "git merge --quit",
    "git reset", "git reset -- file", "git reset HEAD file", "git reset file", "git reset --patch",
  ]) {
    for (const trigger of [...triggers.map(item => item.trigger!.when), ...guide.triggers]) {
      if (trigger.commandMatches) assert.doesNotMatch(command, new RegExp(trigger.commandMatches, "i"))
    }
  }
})

test("without the worktrees the triggers that offer the worktree commands are gone", () => {
  const rizzplay = rizzplayOf({ ...ALL_ON, worktrees: false })
  for (const { id } of RESOLVING_TRIGGERS) {
    assert.ok(
      !rizzplay.conditionalInstructions.some((entry) => entry.id === id),
      `${id} is still there without the worktrees`,
    )
  }
})

test("the reset guard speaks for the base branch of the primary checkout and not for a linked worktree", () => {
  const play = rizzplayOf(ALL_ON)
  const instruction = play.conditionalInstructions.find((entry) => entry.id === "rattorney-primary-realign-instead-of-reset")
  assert.ok(instruction !== undefined, "the reset guard is no instruction of the deck")
  const pattern = instruction.trigger?.when?.commandMatches
  assert.ok(pattern !== undefined, "the reset guard has no command trigger")
  const matches = (command: string) => new RegExp(pattern, "i").test(command)

  // The reset that moves a branch onto the base branch is the one the realignment replaces.
  for (const command of [
    "git reset --hard origin/main",
    "cd repo && git reset -q --hard origin/main",
    "git reset --hard main",
    "git reset --keep origin/main",
  ]) {
    assert.ok(matches(command), `"${command}" does not bring the realignment`)
  }
  // The reset of the branch of a linked worktree is the work of that worktree: the realignment
  // does not touch it, so the guard stays silent instead of misdirecting the session.
  for (const command of [
    "git reset --hard",
    "git reset --hard HEAD~2",
    "git reset --hard 4f2c1ab",
    "git reset --merge HEAD~1",
  ]) {
    assert.ok(!matches(command), `"${command}" misdirects a linked worktree to the realignment`)
  }
  // The scope of the guard is the base branch of the primary checkout, and every form says so.
  for (const form of [instruction.forms.full, instruction.forms.brief, instruction.trigger?.followUpAction ?? ""]) {
    assert.ok(form.includes("base branch"), `a form of the reset guard does not name the base branch: ${form}`)
    assert.ok(form.includes("primary checkout"), `a form of the reset guard does not name the primary checkout: ${form}`)
  }
  assert.match(instruction.forms.full, /linked worktree/)
})

test("the context carries the shape of the store and never its secrets", () => {
  const context = rattorneyRizzdeckContext({
    config: {
      store: { backend: "remote", remote_url: "http://board.example", api_token: "a-token-of-the-board", offline_cache: true },
    } as unknown as AttorneyConfig,
    features: DEFAULT_FEATURES,
    tools: {},
  })
  assert.deepEqual(context.config?.["store"], { backend: "remote", offline_cache: true })
  assert.ok(!JSON.stringify(context).includes("a-token-of-the-board"))
})

test("request and configuration guides wait for relevant work", () => {
  const play = rizzplayOf(ALL_ON)
  assert.ok(!play.reminders.some(item => item.id === "request-contract"), "rizzstructions asks for the reading itself")
  for (const [id, prompt] of [["use-rattorney", "check rattorney config"], ["use-request-contract", "explain the request contract"]]) {
    const guide = play.skills.find(item => item.id === id)!
    assert.ok(!guide.always)
    const matches = (text: string) => guide.triggers.some(trigger =>
      trigger.promptMatches && new RegExp(trigger.promptMatches, "i").test(text))
    assert.ok(!matches("do 1."))
    assert.ok(matches(prompt))
  }
})

test("TST-RAT-190: refused close of a landed task triggers confirm-delivery instruction and manage-tasks names it", () => {
  const confirmId = "rattorney-confirm-delivery-after-repair"
  const confirmCmd = "rattorney task confirm-delivery"
  const closeCmd = "rattorney task close"
  const closeRefusal = "Complete delivery and confirm the landed revision on main before closing."

  const play = rizzplayOf({ ...DEFAULT_FEATURES, tasks: true })
  const instruction = play.conditionalInstructions.find((entry) => entry.id === confirmId)
  assert.ok(instruction !== undefined, `${confirmId} is no instruction of the deck`)
  assert.deepEqual(instruction.on, ["tool.after"])
  const pattern = instruction.trigger?.when?.outputMatches
  assert.ok(pattern !== undefined, `${confirmId} has no output trigger`)
  assert.match(`REFUSED: ${closeRefusal}`, new RegExp(pattern, "i"))
  assert.doesNotMatch("Task t-1 closed as completed.", new RegExp(pattern, "i"))
  // The refusal is read in the output of the close of rattorney and nowhere else: a tool of
  // another program that happens to print the sentence must not open the window.
  assert.deepEqual(
    instruction.trigger?.when?.tools,
    ["rattorney_close_task", "mcp__rattorney__close_task"],
    `${confirmId} does not name the close of rattorney`,
  )
  // The same close through the command line is the same work: the window opens on it as well,
  // and it names the command that the follow-up action prints.
  const cli = instruction.trigger?.any?.[0]
  assert.ok(cli !== undefined, `${confirmId} does not answer to the close on the command line`)
  assert.match(closeCmd, new RegExp(cli.commandMatches ?? "", "i"))
  assert.equal(cli.outputMatches, pattern, `${confirmId} reads another output on the command line`)
  // The window lasts as long as the recovery lasts: the repair, the check of `wotter status` and
  // the confirmation happen before the close, so the reminder may not drop with the step that
  // brought the refusal.
  const until = instruction.until
  assert.ok(typeof until === "object" && until !== null, `${confirmId} drops its window with the step`)
  const untilPattern = (until as { readonly commandMatches?: string }).commandMatches
  assert.ok(untilPattern !== undefined, `${confirmId} has no command in its window`)
  assert.match(closeCmd, new RegExp(untilPattern, "i"))
  assert.doesNotMatch(confirmCmd, new RegExp(untilPattern, "i"))
  assert.doesNotMatch("wotter status", new RegExp(untilPattern, "i"))
  for (const form of [instruction.forms.full, instruction.forms.brief, instruction.trigger?.followUpAction ?? ""]) {
    assert.ok(form.includes(confirmCmd) && form.includes(closeCmd), `a form of ${confirmId} misses a command: ${form}`)
  }

  const skill = play.skills.find((entry) => entry.id === "manage-tasks")
  assert.ok(skill !== undefined)
  assert.ok(JSON.stringify(skill).includes(confirmCmd), "manage-tasks does not name the confirmation")
  const off = rizzplayOf({ ...DEFAULT_FEATURES, tasks: false })
  assert.ok(!off.conditionalInstructions.some((entry) => entry.id === confirmId), `${confirmId} is still there without tasks`)
})

/** A condition on the work of a session, as the deck holds it. */
interface WorkCondition {
  readonly tools?: readonly string[]
  readonly commandMatches?: string
  readonly outputMatches?: string
  readonly promptMatches?: string
}

/** The work of a step of a session, as a trigger reads it. */
interface Work {
  readonly tool?: string
  readonly command?: string
  readonly output?: string
  readonly prompt?: string
}

/**
 * Whether the window of an instruction opens for the given work.
 *
 * The rules are the ones of the engine (`rizzstructions`): every predicate of a condition has
 * to hold, and the conditions of the window are alternatives - the first one and the ones
 * beside it.
 */
function opensWindow(
  window: { readonly when: WorkCondition; readonly any?: readonly WorkCondition[] },
  work: Work,
): boolean {
  const holds = (condition: WorkCondition): boolean => {
    if (condition.tools && !condition.tools.some((name) => name.toLowerCase() === (work.tool ?? "").toLowerCase())) {
      return false
    }
    if (condition.commandMatches && !new RegExp(condition.commandMatches, "i").test(work.command ?? "")) return false
    if (condition.outputMatches && !new RegExp(condition.outputMatches, "i").test(work.output ?? "")) return false
    if (condition.promptMatches && !new RegExp(condition.promptMatches, "i").test(work.prompt ?? "")) return false
    return true
  }
  return holds(window.when) || (window.any ?? []).some(holds)
}

test("the window of the confirm-delivery opens on the close of rattorney and on nothing else", () => {
  const play = rizzplayOf({ ...DEFAULT_FEATURES, tasks: true })
  const instruction = play.conditionalInstructions.find((entry) => entry.id === "rattorney-confirm-delivery-after-repair")
  const window = instruction?.trigger
  assert.ok(window !== undefined, "the instruction of the deck has no trigger")
  const refusal = "REFUSED: Complete delivery and confirm the landed revision on main before closing."

  // The close through the tool of the machine.
  assert.ok(opensWindow(window, { tool: "mcp__rattorney__close_task", output: refusal }))
  assert.ok(opensWindow(window, { tool: "rattorney_close_task", output: refusal }))
  // The same close through the command line.
  assert.ok(opensWindow(window, { tool: "bash", command: "rattorney task close t-1", output: refusal }))
  // Another tool, another command: the window stays closed.
  assert.ok(!opensWindow(window, { tool: "bash", command: "grep -r 'Complete delivery' .", output: refusal }))
  assert.ok(!opensWindow(window, { tool: "mcp__other__close_task", output: refusal }))
  // A close that was not refused opens nothing.
  assert.ok(!opensWindow(window, { tool: "mcp__rattorney__close_task", output: "Task t-1 closed as completed." }))
  assert.ok(!opensWindow(window, { tool: "bash", command: "rattorney task close t-1", output: "Task t-1 closed as completed." }))
})

/**
 * The four skills of rattorney that answer to the two shapes of one work: the command line of
 * the shell and the tool of the MCP server.
 *
 * A tool of the MCP server carries the name of the IDE that calls it: `mcp__rattorney__claim_task`
 * in Claude Code and `rattorney_claim_task` in OpenCode. A call of the shell carries the name of
 * the shell: `Bash`.
 */
const TWO_SHAPE_SKILLS: readonly {
  readonly id: string
  readonly command: string
  readonly tools: readonly string[]
}[] = [
  {
    id: "manage-tasks",
    command: "rattorney task list",
    tools: ["list_tasks", "list_ready_tasks", "get_task", "get_task_history", "create_task", "claim_task", "update_task", "close_task", "release_task"],
  },
  {
    id: "manage-incidents",
    command: "rattorney incident list",
    tools: ["list_incidents", "get_incident", "report_incident", "update_incident"],
  },
  {
    id: "memorize-information",
    command: "rattorney memory add --title \"A lesson\"",
    tools: ["add_memory"],
  },
  {
    id: "remember-information",
    command: "rattorney memory search \"a lesson\"",
    tools: ["search_memories", "list_memories", "get_memory"],
  },
]

/**
 * The window of a skill: its triggers are the alternatives that open it, the first one and the
 * ones beside it.
 */
function windowOfSkill(skill: { readonly triggers: readonly WorkCondition[] }): {
  readonly when: WorkCondition
  readonly any: readonly WorkCondition[]
} {
  assert.ok(skill.triggers.length > 0, "the skill has no trigger")
  return { when: skill.triggers[0], any: skill.triggers.slice(1) }
}

/** Every condition on the work that the deck holds, wherever it stands in it. */
function workConditions(play: Rizzplay): { readonly where: string; readonly condition: WorkCondition }[] {
  const found: { where: string; condition: WorkCondition }[] = []
  for (const skill of play.skills) {
    for (const trigger of skill.triggers) found.push({ where: `the trigger of ${skill.id}`, condition: trigger })
  }
  for (const reminder of play.reminders) {
    for (const trigger of reminder.triggers ?? []) found.push({ where: `the trigger of ${reminder.id}`, condition: trigger })
  }
  for (const instruction of play.conditionalInstructions) {
    const window = instruction.trigger
    if (window === undefined) continue
    found.push({ where: `the trigger of ${instruction.id}`, condition: window.when })
    for (const alternative of window.any ?? []) {
      found.push({ where: `the trigger of ${instruction.id}`, condition: alternative })
    }
  }
  return found
}

test("the work skills of rattorney answer to their command and to their MCP tools", () => {
  const play = rizzplayOf(ALL_ON)
  for (const { id, command, tools } of TWO_SHAPE_SKILLS) {
    const skill = play.skills.find((entry) => entry.id === id)
    assert.ok(skill !== undefined, `${id} is missing from the rizzplay`)
    const window = windowOfSkill(skill)

    // The command line of the shell.
    assert.ok(opensWindow(window, { tool: "Bash", command }), `${id} does not answer to "${command}"`)
    // The tools of the MCP server, in the spelling of every IDE.
    for (const tool of tools) {
      assert.ok(opensWindow(window, { tool: `mcp__rattorney__${tool}` }), `${id} does not answer to mcp__rattorney__${tool}`)
      assert.ok(opensWindow(window, { tool: `rattorney_${tool}` }), `${id} does not answer to rattorney_${tool}`)
    }
  }
})

test("the command of the work skills of rattorney answers to the command and to nothing else", () => {
  const play = rizzplayOf(ALL_ON)
  const matches = (id: string, command: string) => {
    const skill = play.skills.find((entry) => entry.id === id)
    assert.ok(skill !== undefined, `${id} is missing from the rizzplay`)
    return opensWindow(windowOfSkill(skill), { tool: "Bash", command })
  }
  // The command of the memory of one shape does not answer to the other.
  assert.ok(matches("memorize-information", "rattorney memory add --title \"A lesson\""))
  assert.ok(!matches("memorize-information", "rattorney memory search \"a lesson\""))
  assert.ok(matches("remember-information", "rattorney memory export --out ./memories"))
  assert.ok(!matches("remember-information", "rattorney memory import --dir ./corpus"))
  // The word inside a path or inside a text is not a command.
  assert.ok(!matches("manage-tasks", "/usr/local/bin/rattorney task list"))
  assert.ok(!matches("manage-tasks", "grep -r 'rattorney task' ."))
  assert.ok(!matches("manage-incidents", "echo \"rattorney incident list\""))
})

test("every work skill of rattorney has one trigger for its tools and one for its command", () => {
  const play = rizzplayOf(ALL_ON)
  for (const { id, tools } of TWO_SHAPE_SKILLS) {
    const skill = play.skills.find((entry) => entry.id === id)
    assert.ok(skill !== undefined, `${id} is missing from the rizzplay`)
    const withTools = skill.triggers.filter((trigger) => trigger.tools !== undefined)
    const withCommand = skill.triggers.filter((trigger) => trigger.commandMatches !== undefined)
    assert.equal(withTools.length, 1, `${id} has ${withTools.length} triggers with tools`)
    assert.equal(withCommand.length, 1, `${id} has ${withCommand.length} triggers with a command`)
    // The tools and the command are two shapes of one work: they stand in two objects, so that the
    // conditions of one object can hold.
    assert.deepEqual(Object.keys(withTools[0]).sort(), ["tools"], `${id} mixes the tools with another condition`)
    assert.deepEqual(Object.keys(withCommand[0]).sort(), ["commandMatches"], `${id} mixes the command with another condition`)
    // The tools of the skill, each in the spelling of every IDE.
    assert.deepEqual(
      [...(withTools[0].tools ?? [])].sort(),
      [...tools.flatMap((tool) => [`mcp__rattorney__${tool}`, `rattorney_${tool}`])].sort(),
      `${id} names other tools`,
    )
  }
  // No call of an IDE carries the name of the MCP server alone, so a trigger that names it can
  // never match.
  for (const { where, condition } of workConditions(play)) {
    assert.ok(!(condition.tools ?? []).includes("rattorney"), `${where} names the tool rattorney`)
  }
})

test("the warning about a missing documentation follows the documentation warning and the commit format", () => {
  // The warning reads the headers of the commits: without the commit format there is no warning,
  // and the configuration refuses the documentation warning without the commit format
  // (SRQ-RAT-148).
  const on = compile({ features: { documentationWarning: true, commitFormat: true } })
  assert.match(on.text, /The warning about a missing documentation/)
  for (const features of [
    { documentationWarning: false, commitFormat: true },
    // The configuration the validation refuses: the deck names no warning there either.
    { documentationWarning: true, commitFormat: false },
    { documentationWarning: false, commitFormat: false },
  ]) {
    const off = compile({ features })
    assert.ok(
      !off.text.includes("The warning about a missing documentation"),
      `the warning is there with ${JSON.stringify(features)}`,
    )
  }
  // The rule the deck follows is the rule of the configuration: the documentation warning
  // cannot be enabled while the commit format is disabled.
  assert.throws(
    () => mergeFeatures({ documentationWarning: true, commitFormat: false }),
    /Feature "documentationWarning" cannot be enabled while "commitFormat" is disabled/,
  )
})

test("every condition of the deck is asked for somewhere", () => {
  const conditions = (deck as unknown as { conditions?: Record<string, unknown> }).conditions ?? {}
  const asked = new Set<string>()
  collectConditionNames(deck, asked)
  const unused = Object.keys(conditions).filter((name) => !asked.has(name))
  assert.deepEqual(unused, [], `the deck holds conditions that nothing asks for: ${unused.join(", ")}`)
})
