import assert from "node:assert/strict"
import {
  execFileSync,
  type ChildProcess,
} from "node:child_process"
import {
  mkdtempSync,
  realpathSync,
  writeFileSync,
} from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  MemoryStore,
  RECORD_SCHEMA_VERSION,
  startRattorneyHttpServer,
  type JsonRpcResponse,
  type MessageRecord,
  type RattorneyHttpServer,
} from "../src/index.js"
export const SERVICE_TOKEN = "test-service-token"
export const SESSION = "ses_remote_test"
/**
 * The root of the service - a directory outside every workspace.
 *
 * The service serves a remote client, not the workspace of this repository: a root that
 * registers no requirements keeps the requirement gate out of the way of these tests.
 */
const SERVICE_ROOT = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-remote-root-")))

/** Start the service on a free port of the loopback interface. Proves TST-RAT-003, TST-RAT-121, TST-RAT-122 — the system requirements whose proof this suite carries. */
export async function startService(store = new MemoryStore()): Promise<RattorneyHttpServer> {
  return await startRattorneyHttpServer({
    store,
    token: SERVICE_TOKEN,
    host: "127.0.0.1",
    port: 0,
    defaultSession: SESSION,
    repoRoot: SERVICE_ROOT,
  })
}
/** The text of the first content block of an MCP tool result, without the marks of the context. */
export function toolText(res: JsonRpcResponse): string {
  const result = res.result as { content?: Array<{ type: string; text?: string }> }
  const first = result.content?.[0]
  assert.ok(first, "the tool answered with content")
  return (first.text ?? "").split("\n").filter((line) => !line.startsWith("Informative note to all agents:")).join("\n")
}
/** A scratch git repository with one commit - the ground the commit gate works on. */
export function initScratchRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-remote-")))
  const git = (args: string[]) => execFileSync("git", args, { cwd: dir, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
  git(["init", "-b", "main"])
  git(["config", "user.name", "Test User"])
  git(["config", "user.email", "test@localhost"])
  git(["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
  git(["add", "README.md"])
  git(["commit", "-m", "initial"])
  return dir
}
/** Wait until the service prints the address it listens on, and return that address. */
export async function waitForListeningUrl(child: ChildProcess): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    let seen = ""
    const timer = setTimeout(() => {
      reject(new Error(`the service did not report its address:\n${seen}`))
    }, 15000)
    child.stdout?.on("data", (chunk: Buffer | string) => {
      seen += String(chunk)
      const match = /listens on (http:\/\/\S+)/.exec(seen)
      if (match) {
        clearTimeout(timer)
        resolve(match[1])
      }
    })
    child.once("exit", (code) => {
      clearTimeout(timer)
      reject(new Error(`the service exited with code ${code}:\n${seen}`))
    })
  })
}
/** The message record of one request - the first of the five databases. */
export function makeRecord(): MessageRecord {
  return {
    id: "msg:2026-11-29T00-00-00-000Z:ses_remote_test",
    schemaVersion: RECORD_SCHEMA_VERSION,
    type: "message",
    session: SESSION,
    received: "2026-11-29T00:00:00.000Z",
    stamp: "2026-11-29T00-00-00-000Z",
    state: "reading",
    prompt: "Add the remote store",
    requests: [{ id: "2026-11-29T00-00-00-000Z_r1", state: "open", reading: { title: "Add the remote store" } }],
    updatedAt: "2026-11-29T00:00:00.000Z",
  }
}
