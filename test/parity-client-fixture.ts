import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { gitEnvironment } from "../src/core/git-environment.js"
import { RequestContractEngine } from "../src/core/engine.js"
import { WorkEngine } from "../src/core/work-engine.js"
import { handleRattorneyMcpRequest, type RattorneyMcpDeps } from "../src/adapters/mcp-server.js"
import { startRattorneyHttpServer, type RattorneyHttpServer } from "../src/adapters/http-server.js"
import { landBranch } from "../src/land/land-branch.js"
import type { LandResult } from "../src/land/land-result.js"
import { gitIsCommitApproved, gitIsTreeApproved, gitRecordApprovedCommit } from "../src/hooks/git-approval.js"
import { MemoryStore } from "../src/store/memory.js"
import { RemoteHttpStore } from "../src/store/remote.js"
import type { Store } from "../src/store/types.js"
import { createWorktreeTemplate, initStandardWorktreeFixture, type WorktreeFixture } from "./git-worktree-template.js"
import { runCliWithEnvironment, runWithEnvironment } from "./guidance-mode-fixture.js"

/**
 * Cross-client invocation adapters (CLI, MCP, HTTP REST, HTTP MCP, and direct API) for §3
 * verdict parity tests (`t-79e6c4`).
 */

export const PARITY_HTTP_TOKEN = "parity-full-token"
export const PARITY_SUPERVISE_TOKEN = "parity-supervise-token"

export interface ClaimVerdict {
  readonly granted: boolean
  readonly detail: string
}

export interface ValidateVerdict {
  readonly recorded: boolean
  readonly text: string
}

export interface LandVerdict {
  readonly ok: boolean
  readonly published: boolean
  readonly stage: "landed" | "preflight" | "rebase"
  readonly conflict: boolean
  readonly backupShaPresent: boolean
  readonly landedCount: number
  readonly problemsText: string
}

const LAND_PARITY_TEMPLATE = createWorktreeTemplate("rattorney-parity-land-", (fixture) =>
  initStandardWorktreeFixture(fixture, { email: "parity@localhost", name: "parity", commitWorktree: false }),
)

/** Call a Rattorney MCP tool over JSON-RPC HTTP (`POST /mcp`). */
export async function callHttpMcpTool(
  serverUrl: string,
  name: string,
  args: Record<string, unknown>,
  token: string = PARITY_HTTP_TOKEN,
): Promise<{ readonly refused: boolean; readonly text: string }> {
  const res = await fetch(`${serverUrl}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
  })
  assert.equal(res.status, 200, `POST /mcp expected HTTP 200, got ${res.status}`)
  const payload = (await res.json()) as {
    error?: { message?: string }
    result?: { isError?: boolean; content?: Array<{ text?: string }> }
  }
  if (payload.error) return { refused: true, text: payload.error.message ?? "MCP error" }
  return { refused: payload.result?.isError === true, text: payload.result?.content?.[0]?.text ?? "" }
}

/** Call a Rattorney MCP tool directly in-process via `handleRattorneyMcpRequest`. */
export async function callInProcessMcpTool(
  store: Store,
  name: string,
  args: Record<string, unknown>,
  opts: {
    readonly session?: string
    readonly repoRoot?: string
    readonly env?: NodeJS.ProcessEnv
    readonly warn?: (message: string) => void
  } = {},
): Promise<{ readonly refused: boolean; readonly text: string; readonly jsonRpcError?: string }> {
  const effectiveEnv = { ...process.env, ...opts.env }
  const work = new WorkEngine(store, undefined, { env: effectiveEnv })
  const deps: RattorneyMcpDeps = {
    engine: new RequestContractEngine(store, work),
    store,
    work,
    defaultSession: opts.session ?? "ses-parity",
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
    env: effectiveEnv,
    warn: opts.warn ?? (() => {}),
  }
  const response = await handleRattorneyMcpRequest(
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
    deps,
  )
  if (response?.error) {
    return { refused: true, text: response.error.message, jsonRpcError: response.error.message }
  }
  const result = response?.result as { isError?: boolean; content?: Array<{ text?: string }> } | undefined
  return { refused: result?.isError === true, text: result?.content?.[0]?.text ?? "" }
}

/** Start a loopback Rattorney HTTP server bound to an isolated store. */
export async function startParityHttpServer(
  store: Store,
  opts: { readonly repoRoot?: string; readonly defaultSession?: string } = {},
): Promise<RattorneyHttpServer> {
  return await startRattorneyHttpServer({
    store,
    token: PARITY_HTTP_TOKEN,
    superviseToken: PARITY_SUPERVISE_TOKEN,
    host: "127.0.0.1",
    port: 0,
    ...(opts.repoRoot ? { repoRoot: opts.repoRoot } : {}),
    ...(opts.defaultSession ? { defaultSession: opts.defaultSession } : {}),
    warn: () => {},
  })
}

/** Execute `claim task` via the four Rattorney clients offering it. */
export async function invokeClaimClient(
  client: "cli" | "mcp" | "http-rest" | "http-mcp",
  store: MemoryStore,
  params: { readonly taskId: string; readonly sessionId: string },
  guidanceEnv: NodeJS.ProcessEnv,
): Promise<ClaimVerdict> {
  if (client === "cli") {
    const res = await runCliWithEnvironment(
      ["task", "claim", params.taskId, "--session", params.sessionId],
      store,
      guidanceEnv,
    )
    return { granted: res.code === 0, detail: res.code === 0 ? res.stdout : `${res.stderr}\n${res.stdout}`.trim() }
  }
  if (client === "mcp") {
    const res = await callInProcessMcpTool(
      store,
      "claim_task",
      { id: params.taskId, session: params.sessionId },
      { session: params.sessionId, env: guidanceEnv },
    )
    return { granted: !res.refused, detail: res.text }
  }
  return await runWithEnvironment(guidanceEnv, async () => {
    const server = await startParityHttpServer(store, { defaultSession: params.sessionId })
    try {
      if (client === "http-rest") {
        const res = await fetch(`${server.url}/supervise/tasks/${encodeURIComponent(params.taskId)}/claim`, {
          method: "POST",
          headers: { authorization: `Bearer ${PARITY_SUPERVISE_TOKEN}`, "content-type": "application/json" },
          body: JSON.stringify({ sessionId: params.sessionId }),
        })
        const body = (await res.json()) as { task?: Record<string, unknown>; error?: string | { message?: string } }
        const detail =
          res.status === 200
            ? JSON.stringify(body.task ?? {})
            : typeof body.error === "string"
              ? body.error
              : (body.error?.message ?? JSON.stringify(body))
        return { granted: res.status === 200, detail }
      }
      const res = await callHttpMcpTool(server.url, "claim_task", { id: params.taskId, session: params.sessionId })
      return { granted: !res.refused, detail: res.text }
    } finally {
      await server.close()
    }
  })
}

/** Execute `validate request` via every Rattorney client offering it. */
export async function invokeValidateClient(
  client: "cli" | "mcp" | "http-mcp",
  store: MemoryStore,
  params: {
    readonly sessionId: string
    readonly requestId: string
    readonly verdict: string
    readonly evidence?: string
    readonly repoRoot?: string
    readonly onNoReply?: Record<string, unknown>
  },
  guidanceEnv: NodeJS.ProcessEnv,
): Promise<ValidateVerdict> {
  if (client === "cli") {
    const argv = [
      "request",
      "validation",
      "--session",
      params.sessionId,
      "--request",
      params.requestId,
      "--verdict",
      params.verdict,
      ...(params.evidence !== undefined ? ["--evidence", params.evidence] : []),
      ...(params.onNoReply !== undefined ? ["--on-no-reply", JSON.stringify(params.onNoReply)] : []),
      ...(params.repoRoot ? ["--repo", params.repoRoot] : []),
    ]
    const res = await runCliWithEnvironment(argv, store, guidanceEnv)
    return { recorded: res.code === 0, text: `${res.stdout}\n${res.stderr}`.trim() }
  }
  const mcpArgs: Record<string, unknown> = {
    session: params.sessionId,
    request: params.requestId,
    verdict: params.verdict,
    ...(params.evidence !== undefined ? { evidence: params.evidence } : {}),
    ...(params.onNoReply !== undefined ? { onNoReply: params.onNoReply } : {}),
  }
  if (client === "mcp") {
    const res = await callInProcessMcpTool(store, "validate_request", mcpArgs, {
      session: params.sessionId,
      repoRoot: params.repoRoot,
      env: guidanceEnv,
    })
    return { recorded: !res.refused, text: res.text }
  }
  return await runWithEnvironment(guidanceEnv, async () => {
    const server = await startParityHttpServer(store, { defaultSession: params.sessionId, repoRoot: params.repoRoot })
    try {
      const res = await callHttpMcpTool(server.url, "validate_request", mcpArgs)
      return { recorded: !res.refused, text: res.text }
    } finally {
      await server.close()
    }
  })
}

/** Git env isolated from user/global git config for deterministic parity fixtures. */
export function parityGitEnv(): NodeJS.ProcessEnv {
  return { ...gitEnvironment(), GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_SYSTEM: "/dev/null" }
}

/** Clone a fresh worktree fixture (bare remote + primary checkout + linked `feature/x` worktree). */
export function cloneLandFixture(): WorktreeFixture {
  return LAND_PARITY_TEMPLATE.clone()
}

/** Safely remove a cloned worktree fixture directory. */
export function removeLandFixture(fixture: WorktreeFixture): void {
  try {
    rmSync(fixture.root, { recursive: true, force: true })
  } catch {
    execFileSync("chmod", ["-R", "u+w", fixture.root])
    rmSync(fixture.root, { recursive: true, force: true })
  }
}

/** Commit one file inside a fixture worktree and return the full commit SHA. */
export function commitWorktreeFile(fixture: WorktreeFixture, fileName: string, content: string): string {
  const env = parityGitEnv()
  writeFileSync(join(fixture.worktree, fileName), content, "utf8")
  execFileSync("git", ["add", "--", fileName], { cwd: fixture.worktree, env })
  execFileSync("git", ["commit", "-q", "-m", `work ${fileName}`], { cwd: fixture.worktree, env })
  return execFileSync("git", ["rev-parse", "HEAD"], { cwd: fixture.worktree, env, encoding: "utf8" }).trim()
}

/** Normalize a `LandResult` into a stage-aware verdict for cross-client comparison. */
export function classifyLandResult(result: LandResult): LandVerdict {
  const stage: LandVerdict["stage"] = result.ok
    ? "landed"
    : result.conflict || result.backupSha !== ""
      ? "rebase"
      : "preflight"
  return {
    ok: result.ok,
    published: result.published,
    stage,
    conflict: result.conflict,
    backupShaPresent: result.backupSha !== "",
    landedCount: result.landedCommits.length,
    problemsText: result.problems.join("\n"),
  }
}

/** Execute `land branch` via CLI (direct store), CLI over HTTP (`RemoteHttpStore`), or direct API. */
export async function invokeLandClient(
  client: "cli-local" | "cli-http" | "api",
  fixture: WorktreeFixture,
  store: MemoryStore,
  opts: { readonly fromPrimary?: boolean; readonly commitGateEnabled: boolean },
  guidanceEnv: NodeJS.ProcessEnv,
): Promise<LandVerdict> {
  const env = parityGitEnv()
  execFileSync("git", ["config", "rattorney.commitGate", opts.commitGateEnabled ? "true" : "false"], {
    cwd: fixture.repo,
    env,
  })
  execFileSync("git", ["config", "rattorney.commitFormat", "false"], { cwd: fixture.repo, env })
  const targetDir = opts.fromPrimary ? fixture.repo : fixture.worktree

  if (client === "api") {
    const branch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
      cwd: targetDir,
      env,
      encoding: "utf8",
    }).trim()
    const result = await runWithEnvironment(guidanceEnv, () =>
      landBranch({
        repoRoot: targetDir,
        primaryRoot: fixture.repo,
        worktreePath: targetDir,
        branch,
        base: "main",
        remote: "origin",
        dryRun: false,
        keepWorktree: false,
        isPrimaryCheckout: opts.fromPrimary === true,
        commitFormatEnabled: false,
        commitGateEnabled: opts.commitGateEnabled,
        documentationWarningEnabled: false,
        checkCommitFormat: async () => [],
        checkLedger: async (sha) => {
          const approved =
            (await gitIsCommitApproved(store, targetDir, sha)) ||
            (await gitIsTreeApproved(store, targetDir, sha))
          return approved
            ? []
            : [`Commit ${sha.slice(0, 8)} has no approval in the ledger. Run: rattorney commit attest --sha ${sha}`]
        },
        recordLedger: async (sha, attribution) => {
          await gitRecordApprovedCommit(store, targetDir, {
            sha,
            requestId: attribution.requestId,
            sessionId: attribution.sessionId,
          })
        },
        stamp: "2026-12-31T12-00-00-000Z",
      }),
    )
    return classifyLandResult(result)
  }

  if (client === "cli-local") {
    const res = await runCliWithEnvironment(["land", "--json"], store, guidanceEnv, targetDir)
    return classifyLandResult(JSON.parse(res.stdout) as LandResult)
  }

  return await runWithEnvironment(guidanceEnv, async () => {
    const server = await startParityHttpServer(store)
    try {
      const remoteStore = new RemoteHttpStore({ url: server.url, token: PARITY_HTTP_TOKEN })
      const res = await runCliWithEnvironment(["land", "--json"], remoteStore, guidanceEnv, targetDir)
      return classifyLandResult(JSON.parse(res.stdout) as LandResult)
    } finally {
      await server.close()
    }
  })
}
