import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import {
  gitDir,
  gitRecordApprovedCommit,
  MemoryStore,
  RemoteHttpStore,
  RequestContractEngine,
  runPreCommitHook,
} from "../src/index.js"
import { cloneScratchRepo } from "./git-worktree-template.js"
import {
  createGuidanceEndpoint,
  GUIDANCE_MODES,
  runCliWithEnvironment,
  runWithEnvironment,
} from "./guidance-mode-fixture.js"
import {
  cloneLandFixture,
  commitWorktreeFile,
  invokeLandClient,
  invokeValidateClient,
  PARITY_HTTP_TOKEN,
  parityGitEnv,
  removeLandFixture,
  startParityHttpServer,
} from "./parity-client-fixture.js"

/**
 * §3 Cross-client and guidance-independence verdict parity: approve commit & land branch (`t-79e6c4`).
 *
 * Proves that commit approval and branch landing reach identical verdicts, tree/path bindings,
 * and stage-specific blockers across CLI (direct and HTTP-backed), MCP, HTTP MCP, and API
 * whether rizzstructions guidance is connected, absent, interrupted mid-session, or reconnected.
 */

const APPROVE_CLIENTS = ["cli-commit", "cli-commit-http", "cli-validate", "mcp-validate", "http-mcp-validate"] as const
const LAND_CLIENTS = ["cli-local", "cli-http", "api"] as const

test("§3 parity — approve commit: CLI (direct & HTTP store), MCP, and HTTP MCP bind identical tree/paths approvals and refuse identical drift/unapproved/unvalidated cases", async (t) => {
  const endpoints = await Promise.all(GUIDANCE_MODES.map((mode) => createGuidanceEndpoint(mode)))
  t.after(async () => {
    for (const endpoint of endpoints) await endpoint.close()
  })

  const env = parityGitEnv()
  const agentEnv: NodeJS.ProcessEnv = { ...env, RATTORNEY_SESSION_ID: "ses-approve-parity" }

  for (const endpoint of endpoints) {
    let expectedTreeForMode: string | undefined

    for (const client of APPROVE_CLIENTS) {
      const repo = cloneScratchRepo(mkdtempSync(join(tmpdir(), `rattorney-parity-approve-${client}-`)))
      t.after(() => rmSync(repo, { recursive: true, force: true }))

      writeFileSync(join(repo, "feature.txt"), "approved parity payload\n", "utf8")
      execFileSync("git", ["add", "--", "feature.txt"], { cwd: repo, env })
      const stagedTree = execFileSync("git", ["write-tree"], { cwd: repo, env, encoding: "utf8" }).trim()
      if (expectedTreeForMode === undefined) expectedTreeForMode = stagedTree
      assert.equal(stagedTree, expectedTreeForMode, "all fixtures must produce the identical staged tree")

      const store = new MemoryStore()
      const engine = new RequestContractEngine(store)
      await engine.recordPrompt({ session: "ses-approve-parity", prompt: "Update feature.txt", repo })
      const reading = await engine.recordReading({
        session: "ses-approve-parity",
        requests: [{ title: "Update feature", "requested-action": "Write feature.txt", "expected-result": "feature.txt staged" }],
      })
      const requestId = reading.raisedIds![0]!
      await engine.recordWrittenPaths("ses-approve-parity", ["feature.txt"])

      // Before validation, explicit CLI commit approve (both local and HTTP RemoteHttpStore) refuses identically.
      if (client === "cli-commit" || client === "cli-commit-http") {
        let refusedOutput = ""
        const attemptApprove = async (targetStore: MemoryStore | RemoteHttpStore) => {
          try {
            const res = await runCliWithEnvironment(
              ["commit", "approve", "--repo", repo, "--session", "ses-approve-parity", "--request", requestId, "feature.txt"],
              targetStore,
              endpoint.env,
            )
            assert.notEqual(res.code, 0, `[${client} / ${endpoint.mode}] unvalidated commit approve must refuse`)
            return `${res.stderr}\n${res.stdout}`
          } catch (err) {
            return err instanceof Error ? err.message : String(err)
          }
        }
        if (client === "cli-commit") {
          refusedOutput = await attemptApprove(store)
        } else {
          await runWithEnvironment(endpoint.env, async () => {
            const server = await startParityHttpServer(store)
            try {
              const remoteStore = new RemoteHttpStore({ url: server.url, token: PARITY_HTTP_TOKEN })
              refusedOutput = await attemptApprove(remoteStore)
            } finally {
              await server.close()
            }
          })
        }
        assert.match(refusedOutput, /not been validated yet/i, `[${client} / ${endpoint.mode}] unvalidated blocker`)
        assert.equal(await store.getApprovalToken(gitDir(repo)), undefined)
      }

      // Now approve via the client under test.
      if (client === "cli-commit" || client === "cli-commit-http") {
        await engine.recordValidation({
          session: "ses-approve-parity",
          requestId,
          verdict: "completed",
          evidence: "feature.txt verified",
        })
        if (client === "cli-commit") {
          const res = await runCliWithEnvironment(
            ["commit", "approve", "--repo", repo, "--session", "ses-approve-parity", "--request", requestId, "feature.txt"],
            store,
            endpoint.env,
          )
          assert.equal(res.code, 0, `[${client} / ${endpoint.mode}] approve: ${res.stderr}`)
        } else {
          await runWithEnvironment(endpoint.env, async () => {
            const server = await startParityHttpServer(store)
            try {
              const remoteStore = new RemoteHttpStore({ url: server.url, token: PARITY_HTTP_TOKEN })
              const res = await runCliWithEnvironment(
                ["commit", "approve", "--repo", repo, "--session", "ses-approve-parity", "--request", requestId, "feature.txt"],
                remoteStore,
                endpoint.env,
              )
              assert.equal(res.code, 0, `[${client} / ${endpoint.mode}] HTTP approve: ${res.stderr}`)
            } finally {
              await server.close()
            }
          })
        }
      } else {
        const validateClient = client === "cli-validate" ? "cli" : client === "mcp-validate" ? "mcp" : "http-mcp"
        const res = await invokeValidateClient(
          validateClient,
          store,
          {
            sessionId: "ses-approve-parity",
            requestId,
            verdict: "completed",
            evidence: "feature.txt verified",
            repoRoot: repo,
          },
          endpoint.env,
        )
        assert.equal(res.recorded, true, `[${client} / ${endpoint.mode}] validate-approve: ${res.text}`)
      }

      const approval = await store.getApprovalToken(gitDir(repo))
      assert.ok(approval, `[${client} / ${endpoint.mode}] approval token must exist`)
      assert.equal(approval.tree, stagedTree, `[${client} / ${endpoint.mode}] exact approved tree`)
      assert.deepEqual(approval.paths, ["feature.txt"], `[${client} / ${endpoint.mode}] exact approved paths`)
      assert.equal(approval.requestId, requestId)

      // Staging an unapproved extra path refuses identically across all clients and guidance modes.
      writeFileSync(join(repo, "extra.txt"), "unapproved file\n", "utf8")
      execFileSync("git", ["add", "--", "extra.txt"], { cwd: repo, env })
      const extraRefusal = await runPreCommitHook(store, engine, repo, agentEnv)
      assert.equal(extraRefusal.exitCode, 1, `[${client} / ${endpoint.mode}] unapproved path must refuse`)
      assert.match(extraRefusal.stderr ?? "", /paths that were not approved/i)
      assert.match(extraRefusal.stderr ?? "", /extra\.txt/)
      execFileSync("git", ["reset", "-q", "HEAD", "--", "extra.txt"], { cwd: repo, env })

      // Drifting the approved file content refuses identically with tree mismatch.
      writeFileSync(join(repo, "feature.txt"), "mutated after approval\n", "utf8")
      execFileSync("git", ["add", "--", "feature.txt"], { cwd: repo, env })
      const driftRefusal = await runPreCommitHook(store, engine, repo, agentEnv)
      assert.equal(driftRefusal.exitCode, 1, `[${client} / ${endpoint.mode}] changed tree must refuse`)
      assert.match(driftRefusal.stderr ?? "", /approved content changed after the approval/i)
      assert.match(driftRefusal.stderr ?? "", new RegExp(stagedTree))

      // Restoring the exact approved tree passes pre-commit gate identically.
      writeFileSync(join(repo, "feature.txt"), "approved parity payload\n", "utf8")
      execFileSync("git", ["add", "--", "feature.txt"], { cwd: repo, env })
      const passHook = await runPreCommitHook(store, engine, repo, agentEnv)
      assert.equal(passHook.exitCode, 0, `[${client} / ${endpoint.mode}] approved tree passes: ${passHook.stderr}`)
    }
  }
})

test("§3 parity — land branch: CLI (local & HTTP store) and API reach identical landed and stage-specific refusal verdicts across all guidance modes", async (t) => {
  const endpoints = await Promise.all(GUIDANCE_MODES.map((mode) => createGuidanceEndpoint(mode)))
  t.after(async () => {
    for (const endpoint of endpoints) await endpoint.close()
  })

  interface LandScenario {
    readonly name: string
    readonly commitGateEnabled: boolean
    readonly fromPrimary?: boolean
    readonly expectedOk: boolean
    readonly expectedStage: "landed" | "preflight" | "rebase"
    readonly blockerPattern?: RegExp
    readonly prepare: (fixture: ReturnType<typeof cloneLandFixture>, store: MemoryStore) => Promise<void>
  }

  const scenarios: readonly LandScenario[] = [
    {
      name: "approved clean branch lands cleanly",
      commitGateEnabled: true,
      expectedOk: true,
      expectedStage: "landed",
      prepare: async (fixture, store) => {
        const sha = commitWorktreeFile(fixture, "feature.txt", "landed content\n")
        await gitRecordApprovedCommit(store, fixture.worktree, {
          sha,
          requestId: "2026-12-31T10-00-00-000Z_r1",
          sessionId: "ses-land-parity",
        })
      },
    },
    {
      name: "unapproved commit is refused at preflight stage",
      commitGateEnabled: true,
      expectedOk: false,
      expectedStage: "preflight",
      blockerPattern: /rattorney commit attest|approval in the ledger|holds no approval/i,
      prepare: async (fixture) => {
        commitWorktreeFile(fixture, "unapproved.txt", "not attested\n")
      },
    },
    {
      name: "dirty worktree is refused at preflight stage",
      commitGateEnabled: false,
      expectedOk: false,
      expectedStage: "preflight",
      blockerPattern: /carries a change|dirty\.txt/i,
      prepare: async (fixture) => {
        commitWorktreeFile(fixture, "clean.txt", "committed\n")
        writeFileSync(join(fixture.worktree, "dirty.txt"), "uncommitted\n", "utf8")
      },
    },
    {
      name: "primary checkout is refused at preflight stage",
      commitGateEnabled: false,
      fromPrimary: true,
      expectedOk: false,
      expectedStage: "preflight",
      blockerPattern: /primary checkout/i,
      prepare: async () => {},
    },
    {
      name: "conflicting base update is refused at rebase stage",
      commitGateEnabled: false,
      expectedOk: false,
      expectedStage: "rebase",
      blockerPattern: /conflict|rebase/i,
      prepare: async (fixture) => {
        const env = parityGitEnv()
        commitWorktreeFile(fixture, "shared.txt", "branch version\n")
        writeFileSync(join(fixture.repo, "shared.txt"), "main conflicting version\n", "utf8")
        execFileSync("git", ["add", "--", "shared.txt"], { cwd: fixture.repo, env })
        execFileSync("git", ["commit", "-q", "-m", "conflicting main commit"], { cwd: fixture.repo, env })
        execFileSync("git", ["push", "-q", "origin", "main"], { cwd: fixture.repo, env })
      },
    },
  ]

  for (const scenario of scenarios) {
    for (const endpoint of endpoints) {
      for (const client of LAND_CLIENTS) {
        const fixture = cloneLandFixture()
        t.after(() => removeLandFixture(fixture))
        const store = new MemoryStore()
        await scenario.prepare(fixture, store)

        const verdict = await invokeLandClient(
          client,
          fixture,
          store,
          { fromPrimary: scenario.fromPrimary, commitGateEnabled: scenario.commitGateEnabled },
          endpoint.env,
        )

        assert.equal(
          verdict.ok,
          scenario.expectedOk,
          `${scenario.name} [${client} / ${endpoint.mode}]: ok mismatch (${verdict.problemsText})`,
        )
        assert.equal(
          verdict.stage,
          scenario.expectedStage,
          `${scenario.name} [${client} / ${endpoint.mode}]: stage mismatch (${verdict.problemsText})`,
        )
        if (scenario.expectedOk) {
          assert.equal(verdict.published, true, `[${client} / ${endpoint.mode}] published`)
          assert.equal(verdict.landedCount, 1, `[${client} / ${endpoint.mode}] landed commits count`)
        } else {
          assert.equal(verdict.published, false, `[${client} / ${endpoint.mode}] refused must not publish`)
          assert.match(
            verdict.problemsText,
            scenario.blockerPattern!,
            `${scenario.name} [${client} / ${endpoint.mode}] blocker text: ${verdict.problemsText}`,
          )
          if (scenario.expectedStage === "rebase") {
            assert.equal(verdict.conflict, true, `[${client} / ${endpoint.mode}] rebase conflict flag`)
            assert.equal(verdict.backupShaPresent, true, `[${client} / ${endpoint.mode}] backup SHA recorded`)
          } else {
            assert.equal(verdict.conflict, false, `[${client} / ${endpoint.mode}] preflight has no conflict`)
            assert.equal(verdict.backupShaPresent, false, `[${client} / ${endpoint.mode}] preflight stops before backup`)
          }
        }
      }
    }
  }
})
