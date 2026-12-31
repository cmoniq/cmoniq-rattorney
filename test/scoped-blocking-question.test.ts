// Proves WF-RAT-05: scoped blockedPaths vs unscoped fail-closed blocking questions.
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import type { LogEvent, LogSink } from "@cmoniq/cmoniq-logging"
import { createLogger } from "@cmoniq/cmoniq-logging"
import { writeFocus, type AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { createSessionContractTool } from "../src/adapters/session-contract-tool.js"
import { DEFAULT_FEATURES } from "../src/charter/features.js"
import {
  activeBlockingScopeOf,
  BLOCKED_PATH_MAX_LENGTH,
  classifyWriteTargets,
  handleRattorneyMcpRequest,
  MemoryStore,
  parseBlockedPaths,
  pathsOverlap,
  RATTORNEY_MCP_TOOLS,
  RequestContractEngine,
  WorkEngine,
  type JsonRpcResponse,
  type RattorneyMcpDeps,
} from "../src/index.js"
import { INPUT_REFUSED, WRITE_GATE_ALLOWED, WRITE_GATE_REFUSED } from "../src/logging/events.js"
import { closeLogger, setLogger } from "../src/logging/logger.js"
import { createSessionWorktree } from "../src/worktree/create-session-worktree.js"
import { publishCatalog } from "./seed-focus-catalog.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { makeRepo } from "./worktree-helpers.js"

function declareWorktreeConfig(repo: string): void {
  mkdirSync(join(repo, ".rattorney"), { recursive: true })
  writeFileSync(
    join(repo, ".rattorney", "worktree.json"),
    JSON.stringify({ copy_dirs: [], link_dirs: [], isolated_branches: [] }, null, 2),
    "utf8",
  )
}

async function withCapturedEvents(fn: (events: LogEvent[]) => Promise<void>): Promise<void> {
  const events: LogEvent[] = []
  const sink: LogSink = {
    name: "scoped-blocking-capture",
    minLevel: "DEBUG",
    write(event: LogEvent): void {
      events.push(event)
    },
  }
  setLogger(createLogger({ name: "rattorney", console: false, file: false, level: "DEBUG", sinks: [sink] }))
  try {
    await fn(events)
  } finally {
    closeLogger()
  }
}

async function callMcp(
  deps: RattorneyMcpDeps,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ readonly isError: boolean; readonly text: string }> {
  const res = (await handleRattorneyMcpRequest(
    {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: toolName, arguments: args },
    },
    deps,
  )) as JsonRpcResponse
  assert.ok(res && !res.error, `MCP tool ${toolName} returned JSON-RPC error: ${JSON.stringify(res?.error)}`)
  const result = res.result as { isError?: boolean; content: Array<{ text: string }> }
  return {
    isError: Boolean(result.isError),
    text: result.content.map((part) => part.text).join("\n"),
  }
}

test("parseBlockedPaths validates, normalizes, deduplicates, and rejects invalid scopes", () => {
  const ok = parseBlockedPaths(["  migrations/ ", "db/schema.sql", "./migrations", "db/schema.sql"])
  assert.equal(ok.ok, true)
  if (ok.ok) {
    assert.deepEqual(ok.paths, ["migrations/", "db/schema.sql"])
  }

  for (const invalid of [
    "migrations/",
    [],
    [""],
    ["   "],
    [123],
    ["migrations/\0evil"],
    ["x".repeat(BLOCKED_PATH_MAX_LENGTH + 1)],
    ["migrations\\001.sql"],
    ["/etc/passwd"],
    ["~/secrets"],
    ["C:/migrations/001.sql"],
    ["."],
    ["./"],
    ["../outside"],
    ["migrations/../src/importer.ts"],
    ["migrations//001.sql"],
  ]) {
    const res = parseBlockedPaths(invalid)
    assert.equal(res.ok, false, `expected invalid blockedPaths ${JSON.stringify(invalid)} to be refused`)
  }
})

test("pathsOverlap matches exact, child, and parent paths without false prefix collisions", () => {
  assert.equal(pathsOverlap("migrations/001.sql", "migrations/"), true)
  assert.equal(pathsOverlap("migrations/sub/002.sql", "migrations"), true)
  assert.equal(pathsOverlap("migrations", "migrations/001.sql"), true)
  assert.equal(pathsOverlap("migrations-v2/001.sql", "migrations/"), false)
  assert.equal(pathsOverlap("src/importer.ts", "migrations/"), false)
  assert.equal(pathsOverlap("docs/importer.md", "migrations/"), false)
})

test("classifyWriteTargets distinguishes statically known writes from uncertain/opaque commands", () => {
  const repo = "/workspace/app"
  assert.deepEqual(
    classifyWriteTargets("edit_file", { Path: `${repo}/src/importer.ts` }, repo, repo),
    { kind: "known", paths: ["src/importer.ts"] },
  )
  assert.deepEqual(
    classifyWriteTargets("bash", { command: "printf 'docs' > docs/importer.md" }, repo, repo),
    { kind: "known", paths: ["docs/importer.md"] },
  )
  assert.deepEqual(
    classifyWriteTargets("bash", { command: "touch src/importer.ts migrations/001.sql" }, repo, repo),
    { kind: "known", paths: ["src/importer.ts", "migrations/001.sql"] },
  )

  for (const uncertain of [
    { tool: "bash", input: { command: "npm run migrate" } },
    { tool: "bash", input: { command: "psql -f migrations/001.sql" } },
    { tool: "bash", input: { command: "echo ok > docs/importer.md && npm run migrate" } },
    { tool: "bash", input: { command: "cp template.sql $OUT" } },
    { tool: "bash", input: { command: "rm -rf *" } },
    { tool: "bash", input: { command: "git checkout -- migrations/001.sql" } },
    { tool: "edit_file", input: { Path: "/tmp/outside.sql" } },
    { tool: "deploy_service", input: { env: "prod" } },
  ]) {
    const res = classifyWriteTargets(uncertain.tool, uncertain.input, repo, repo)
    assert.equal(res.kind, "uncertain", `expected uncertain scope for ${JSON.stringify(uncertain)}`)
  }
})

test("MCP and CLI reject invalid blockedPaths and unimportant ambiguity blockedPaths", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const work = new WorkEngine(store)
  const deps: RattorneyMcpDeps = { engine, store, work, defaultSession: "ses_val" }

  // Schema exposes blockedPaths on both read_request.ambiguity and clarify_request.
  const clarifyTool = RATTORNEY_MCP_TOOLS.find((tool) => tool.name === "clarify_request")
  assert.ok((clarifyTool?.inputSchema.properties as Record<string, unknown>).blockedPaths)

  await withCapturedEvents(async (events) => {
    await engine.recordPrompt({ session: "ses_val", prompt: "Fix importer and migration." })

    const unimportantRes = await callMcp(deps, "read_request", {
      session: "ses_val",
      requests: [
        {
          title: "Fix importer",
          "requested-action": "Fix importer parsing",
          "expected-result": "Importer tests pass",
          ambiguity: { text: "minor formatting", verdict: "unimportant", blockedPaths: ["migrations/"] },
        },
      ],
    })
    assert.equal(unimportantRes.isError, true)
    assert.match(unimportantRes.text, /blockedPaths.*blocking/i)

    const validRead = await callMcp(deps, "read_request", {
      session: "ses_val",
      requests: [
        {
          title: "Fix importer and migration",
          "requested-action": "Fix importer and prepare migration",
          "expected-result": "Importer and migration verified",
        },
      ],
    })
    assert.equal(validRead.isError, false)

    const badClarify = await callMcp(deps, "clarify_request", {
      session: "ses_val",
      questions: ["Backfill or drop null rows?"],
      blockedPaths: ["../outside"],
    })
    assert.equal(badClarify.isError, true)
    assert.match(badClarify.text, /Clarification rejected/i)
    assert.ok(events.some((ev) => ev.event === INPUT_REFUSED))
  })

  // CLI parity: --blocked-path stores scope and rejects traversal.
  await engine.recordPrompt({ session: "ses_cli", prompt: "Fix importer and migration." })
  await engine.recordReading({
    session: "ses_cli",
    requests: [{ title: "Migration", "requested-action": "Prepare migration", "expected-result": "Migration SQL ready" }],
  })
  const badCli = await runCliCapture(
    ["request", "clarify", "--session", "ses_cli", "--question", "Backfill?", "--blocked-path", "/etc/passwd"],
    store,
  )
  assert.equal(badCli.code, 1)
  assert.match(badCli.out, /Clarification rejected/i)

  const okCli = await runCliCapture(
    ["request", "clarify", "--session", "ses_cli", "--question", "Backfill?", "--blocked-path", "migrations/"],
    store,
  )
  assert.equal(okCli.code, 0)
  const parsed = parseMarkedJson(okCli.out) as { ok: boolean; blockedPaths?: string[] }
  assert.equal(parsed.ok, true)
  assert.deepEqual(parsed.blockedPaths, ["migrations/"])
})

test("importer example: blocking question on migrations/ allows importer and docs while holding migrations and uncertain writes across IDEs", async () => {
  const ides: readonly AgenticIde[] = ["opencode", "claude-code", "antigravity"]

  for (const ide of ides) {
    const tmp = mkdtempSync(join(tmpdir(), `rattorney-row5-${ide}-`))
    try {
      const repo = makeRepo(tmp, "repo")
      declareWorktreeConfig(repo)
      const sessionId = `ses-importer-${ide}`
      const wt = createSessionWorktree({ repoRoot: repo, sessionId })
      assert.equal(wt.declared, true)

      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ...publishCatalog(tmp, ["target:demo-app", "domain:general-development"]),
        RATTORNEY_CONTRACT_PUBLISH: "off",
      }
      const store = new MemoryStore()
      const engine = new RequestContractEngine(store)
      const work = new WorkEngine(store)
      const mcpDeps: RattorneyMcpDeps = { engine, store, work, defaultSession: sessionId, repoRoot: wt.path, env }
      const tool = createSessionContractTool({
        engine,
        store,
        features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
        focusEnv: env,
        defaultCwd: wt.path,
        publishContract: async () => {},
      })

      // 1. Prompt arrives and reading splits importer, migration, and docs.
      await tool.handle({
        kind: "prompt",
        ide,
        sessionId,
        prompt: "Fix the import, run the migration, and document it.",
        cwd: wt.path,
        origin: "user",
        marks: [],
        ideDetails: {},
        sources: {},
      })
      const readRes = await engine.recordReading({
        session: sessionId,
        requests: [
          { title: "Fix importer", "requested-action": "Fix CSV importer bug", "expected-result": "Importer tests pass" },
          { title: "Run migration", "requested-action": "Update schema migration", "expected-result": "Migration applied cleanly" },
          { title: "Document importer", "requested-action": "Update importer docs", "expected-result": "Docs match importer behavior" },
        ],
      })
      assert.equal(readRes.ok, true)
      const [rImporter, rMigration, rDocs] = readRes.raisedIds!
      writeFocus(sessionId, {
        requests: [rImporter, rMigration, rDocs],
        abilities: ["target:demo-app", "domain:general-development"],
        setAt: Date.now(),
        toolCalls: 0,
      }, env)

      // 2. Ask a blocking question scoped strictly to migrations/.
      const clarify = await callMcp(mcpDeps, "clarify_request", {
        session: sessionId,
        request: rMigration,
        questions: ["Should the migration backfill null rows or drop them?"],
        blockedPaths: ["migrations/"],
      })
      assert.equal(clarify.isError, false)
      assert.match(clarify.text, /blockedPaths=migrations\//)

      // Open requests view exposes the blocking question and its blockedPaths scope.
      const open = await engine.viewOpen(sessionId)
      const migrationOpen = open.find((entry) => entry.id === rMigration)
      assert.deepEqual(migrationOpen?.blockedPaths, ["migrations/"])
      assert.deepEqual(migrationOpen?.awaiting, ["Should the migration backfill null rows or drop them?"])

      await withCapturedEvents(async (events) => {
        // 3. Independent writes proceed (importer file, docs file, known-target shell write).
        const editImporter = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "edit_file",
          input: { Path: join(wt.path, "src/importer.ts") },
          cwd: wt.path,
        })
        assert.deepEqual(editImporter, [], `${ide}: editing src/importer.ts should proceed`)

        const editDocs = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "write_file",
          input: { Path: join(wt.path, "docs/importer.md") },
          cwd: wt.path,
        })
        assert.deepEqual(editDocs, [], `${ide}: writing docs/importer.md should proceed`)

        const shellDocs = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "bash",
          input: { command: "printf 'updated' > docs/importer.md" },
          cwd: wt.path,
        })
        assert.deepEqual(shellDocs, [], `${ide}: statically known shell write to docs/importer.md should proceed`)

        // 4. Dependent migration writes and parent-dir mutations wait.
        const editMigration = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "edit_file",
          input: { Path: join(wt.path, "migrations/001.sql") },
          cwd: wt.path,
        })
        assert.equal(editMigration.length, 1)
        assert.equal(editMigration[0]?.kind, "refuse")
        assert.match(editMigration[0].reason, /migrations\/001\.sql/)
        assert.match(editMigration[0].reason, /migrations\//)

        const mixedTouch = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "bash",
          input: { command: "touch src/importer.ts migrations/001.sql" },
          cwd: wt.path,
        })
        assert.equal(mixedTouch[0]?.kind, "refuse")

        const removeParent = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "bash",
          input: { command: "rm -rf migrations" },
          cwd: wt.path,
        })
        assert.equal(removeParent[0]?.kind, "refuse")

        // 5. Uncertain-scope / opaque writes still wait.
        const runMigrate = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "bash",
          input: { command: "npm run migrate" },
          cwd: wt.path,
        })
        assert.equal(runMigrate[0]?.kind, "refuse")
        assert.match(runMigrate[0].reason, /uncertain scope/i)

        const mixedOpaque = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "bash",
          input: { command: "echo ok > docs/importer.md && npm run migrate" },
          cwd: wt.path,
        })
        assert.equal(mixedOpaque[0]?.kind, "refuse")
        assert.match(mixedOpaque[0].reason, /uncertain scope/i)

        // 6. Inspection commands stay allowed.
        const inspect = await tool.handle({
          kind: "tool.before",
          ide,
          sessionId,
          tool: "bash",
          input: { command: "cat migrations/001.sql" },
          cwd: wt.path,
        })
        assert.deepEqual(inspect, [])

        // Telemetry records allowed independent writes and state_question refusals with identical definitions.
        const writeAllowed = events.filter((ev) => ev.event === WRITE_GATE_ALLOWED)
        const writeRefused = events.filter((ev) => ev.event === WRITE_GATE_REFUSED)
        assert.equal(writeAllowed.length, 3)
        assert.equal(writeRefused.length, 5)
        assert.ok(writeRefused.every((ev) => ev.fields?.reason === "state_question"))
      })

      // 7. Sibling requests can be validated while rMigration remains open with its blocking question.
      const val1 = await engine.recordValidation({ session: sessionId, requestId: rImporter, verdict: "completed", evidence: "importer tests green" })
      const val3 = await engine.recordValidation({ session: sessionId, requestId: rDocs, verdict: "completed", evidence: "docs updated" })
      assert.equal(val1.ok, true)
      assert.equal(val3.ok, true)

      // 8. Resolving the blocking question restores migration and opaque writes.
      await tool.handle({
        kind: "prompt",
        ide,
        sessionId,
        prompt: "Backfill null rows with empty string and run the migration.",
        cwd: wt.path,
        origin: "user",
        marks: [],
        ideDetails: {},
        sources: {},
      })
      const followUp = await engine.recordReading({
        session: sessionId,
        requests: [
          {
            title: "Backfill and run migration",
            continues: rMigration,
            "requested-action": "Backfill nulls with empty string and run migration",
            "expected-result": "Migration runs cleanly",
          },
        ],
      })
      assert.equal(followUp.ok, true)
      writeFocus(sessionId, {
        requests: followUp.raisedIds!,
        abilities: ["target:demo-app", "domain:general-development"],
        setAt: Date.now(),
        toolCalls: 0,
      }, env)

      const editMigrationAfter = await tool.handle({
        kind: "tool.before",
        ide,
        sessionId,
        tool: "edit_file",
        input: { Path: join(wt.path, "migrations/001.sql") },
        cwd: wt.path,
      })
      assert.deepEqual(editMigrationAfter, [])

      const runMigrateAfter = await tool.handle({
        kind: "tool.before",
        ide,
        sessionId,
        tool: "bash",
        input: { command: "npm run migrate" },
        cwd: wt.path,
      })
      assert.deepEqual(runMigrateAfter, [])
    } finally {
      rmSync(tmp, { recursive: true, force: true })
    }
  }
})

test("unscoped blocking questions stay message-wide, scoped ambiguities inherit on clarify, and mixed scoped+unscoped stays fail-closed", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const repo = "/workspace/demo"

  // 1. Scoped blocking ambiguity on read_request allows disjoint writes before clarify_request,
  //    and clarify_request without explicit blockedPaths inherits the ambiguity scope.
  await engine.recordPrompt({ session: "ses_amb", prompt: "Fix importer and migration.", repo })
  const readAmb = await engine.recordReading({
    session: "ses_amb",
    requests: [
      {
        title: "Importer and migration",
        "requested-action": "Fix importer and migrate schema",
        "expected-result": "Importer and migration pass",
        ambiguity: {
          text: "Should migration backfill nulls?",
          verdict: "blocking",
          blockedPaths: ["migrations/"],
        },
      },
    ],
  })
  assert.equal(readAmb.ok, true)
  const ambId = readAmb.raisedIds![0]

  const disjointBeforeClarify = await engine.checkGate({
    session: "ses_amb",
    tool: "edit_file",
    input: { Path: `${repo}/src/importer.ts` },
    toolStyle: "tools",
    cwd: repo,
    repoRoot: repo,
  })
  assert.equal(disjointBeforeClarify.allowed, true)

  const blockedBeforeClarify = await engine.checkGate({
    session: "ses_amb",
    tool: "edit_file",
    input: { Path: `${repo}/migrations/001.sql` },
    toolStyle: "tools",
    cwd: repo,
    repoRoot: repo,
  })
  assert.equal(blockedBeforeClarify.allowed, false)
  assert.equal(blockedBeforeClarify.refusalKind, "blocked")

  // Calling recordQuestion without blockedPaths inherits ["migrations/"] from the blocking ambiguity.
  const clarifyInherited = await engine.recordQuestion({
    session: "ses_amb",
    requestId: ambId,
    question: "Should migration backfill nulls?",
  })
  assert.equal(clarifyInherited.ok, true)
  assert.deepEqual(clarifyInherited.blockedPaths, ["migrations/"])

  const disjointAfterClarify = await engine.checkGate({
    session: "ses_amb",
    tool: "edit_file",
    input: { Path: `${repo}/docs/importer.md` },
    toolStyle: "tools",
    cwd: repo,
    repoRoot: repo,
  })
  assert.equal(disjointAfterClarify.allowed, true)

  // Adding a second scoped question widens the union; adding an unscoped question reverts to fail-closed.
  const secondScoped = await engine.recordQuestion({
    session: "ses_amb",
    requestId: ambId,
    question: "Which connection pool timeout?",
    blockedPaths: ["config/db.json"],
  })
  assert.equal(secondScoped.ok, true)
  assert.deepEqual(secondScoped.blockedPaths, ["migrations/", "config/db.json"])
  assert.equal(
    (await engine.checkGate({
      session: "ses_amb",
      tool: "edit_file",
      input: { Path: `${repo}/config/db.json` },
      cwd: repo,
      repoRoot: repo,
    })).allowed,
    false,
  )
  assert.equal(
    (await engine.checkGate({
      session: "ses_amb",
      tool: "edit_file",
      input: { Path: `${repo}/src/importer.ts` },
      cwd: repo,
      repoRoot: repo,
    })).allowed,
    true,
  )

  const unscopedFollowUp = await engine.recordQuestion({
    session: "ses_amb",
    requestId: ambId,
    question: "Should we change the public CLI contract too?",
  })
  assert.equal(unscopedFollowUp.ok, true)
  assert.equal(unscopedFollowUp.blockedPaths, undefined)
  const record = await engine.governingRecord("ses_amb")
  assert.equal(activeBlockingScopeOf(record!).kind, "unscoped")
  const blockedAll = await engine.checkGate({
    session: "ses_amb",
    tool: "edit_file",
    input: { Path: `${repo}/src/importer.ts` },
    cwd: repo,
    repoRoot: repo,
  })
  assert.equal(blockedAll.allowed, false)
  assert.equal(blockedAll.refusalKind, "question")
})

test("consolidated refusal combines scoped blocking-question refusal with independent remedies", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-row5-consolidated-"))
  try {
    const repo = makeRepo(tmp, "repo")
    declareWorktreeConfig(repo)
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...publishCatalog(tmp, ["target:demo-app", "domain:general-development"]),
      RATTORNEY_CONTRACT_PUBLISH: "off",
    }
    const store = new MemoryStore()
    const engine = new RequestContractEngine(store)
    const sessionId = "ses-row5-consolidated"
    const tool = createSessionContractTool({
      engine,
      store,
      features: { ...DEFAULT_FEATURES, reqcoonLookup: false },
      focusEnv: env,
      defaultCwd: repo,
      publishContract: async () => {},
    })

    await tool.handle({
      kind: "prompt",
      ide: "opencode",
      sessionId,
      prompt: "Fix importer and migration.",
      cwd: repo,
      origin: "user",
      marks: [],
      ideDetails: {},
      sources: {},
    })
    const read = await engine.recordReading({
      session: sessionId,
      requests: [{ title: "Migration", "requested-action": "Migrate DB", "expected-result": "Migration passes" }],
    })
    assert.equal(read.ok, true)
    await engine.recordQuestion({
      session: sessionId,
      requestId: read.raisedIds![0],
      question: "Backfill nulls?",
      blockedPaths: ["migrations/"],
    })

    // Primary checkout + blocked path => one consolidated refusal naming both (optional focus is advisory under SRQ-RAT-175).
    const refused = await tool.handle({
      kind: "tool.before",
      ide: "opencode",
      sessionId,
      tool: "edit_file",
      input: { Path: join(repo, "migrations/001.sql") },
      cwd: repo,
    })
    assert.equal(refused.length, 1)
    assert.equal(refused[0]?.kind, "refuse")
    assert.match(refused[0].reason, /migrations\/001\.sql/)
    assert.match(refused[0].reason, /Worktree \/ primary checkout/)
    assert.doesNotMatch(refused[0].reason, /\[Session focus\]/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
