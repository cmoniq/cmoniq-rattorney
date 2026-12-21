import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { RequestContractEngine } from "../src/core/engine.js"
import { mutateMessageRecord } from "../src/core/record-mutation.js"
import { extractWrittenPaths } from "../src/core/write-detect.js"
import { gitCommitApprove, runPreCommitHook } from "../src/hooks/git.js"
import { MemoryStore } from "../src/store/memory.js"
import { ConflictError, type Store } from "../src/store/types.js"

function git(cwd: string, args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })
}

/** A repository of the test itself, with the hooks of the machine out of the way. */
function initScratchRepo(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rattorney-parallel-")))
  git(dir, ["init", "-b", "main"])
  git(dir, ["config", "user.name", "Test User"])
  git(dir, ["config", "user.email", "test@localhost"])
  // The global core.hooksPath would refuse the commits of the scratch repo.
  git(dir, ["config", "core.hooksPath", "/dev/null"])
  writeFileSync(join(dir, "README.md"), "# initial\n", "utf8")
  git(dir, ["add", "README.md"])
  git(dir, ["commit", "-m", "initial"])
  return dir
}

/** The paths of the record of a session, in the order the record holds them. */
async function pathsOfRecord(store: MemoryStore, session: string): Promise<string[]> {
  const records = await store.listMessagesBySession(session)
  const record = records[records.length - 1]
  return [...(record.paths ?? [])].sort()
}

/**
 * A store that lets two writers read the same revision before either of them writes.
 *
 * The delay after the read gives the second writer the chance to read the record the first
 * writer is about to change - the race the guard has to survive.
 */
function racingStore(inner: MemoryStore): Store {
  return new Proxy(inner, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver)
      if (prop !== "getMessage") return typeof value === "function" ? value.bind(target) : value
      return async (id: string) => {
        const doc = await target.getMessage(id)
        await new Promise((resolve) => setImmediate(resolve))
        return doc
      }
    },
  })
}

test("the record of a session holds every path that parallel write calls wrote", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  await engine.recordPrompt({ session: "ses_parallel", prompt: "write the files" })

  const paths = ["one.ts", "two.ts", "three.ts", "four.ts", "five.ts"]
  await Promise.all(paths.map((path) => engine.recordWrittenPaths("ses_parallel", [path])))

  assert.deepEqual(await pathsOfRecord(store, "ses_parallel"), [...paths].sort())
})

test("a commit of paths that were written in parallel passes the pre-commit gate", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const session = "ses_gate"

  await engine.recordPrompt({ session, prompt: "write the files" })
  const reading = await engine.recordReading({
    session,
    requests: [{ "requested-action": "write the files", "expected-result": "the files exist" }],
  })
  const requestId = reading.raisedIds?.[0]
  assert.ok(requestId)

  const paths = ["one.ts", "two.ts", "three.ts"]
  for (const path of paths) writeFileSync(join(repo, path), `export const ${path} = 1\n`, "utf8")
  await Promise.all(paths.map((path) => engine.recordWrittenPaths(session, [path])))

  // The approval of the request covers the paths the record names - every one of them.
  const recorded = await pathsOfRecord(store, session)
  assert.deepEqual(recorded, [...paths].sort())
  const validated = await engine.recordValidation({
    session,
    requestId,
    verdict: "completed",
    expectedResult: "the files exist",
    evidence: "the files are written",
    validatedPaths: recorded,
  })
  assert.equal(validated.ok, true)

  await gitCommitApprove(store, repo, recorded, { requestId, sessionId: session })
  git(repo, ["add", "--", ...recorded])

  const outcome = await runPreCommitHook(store, engine, repo, {
    ...process.env,
    RATTORNEY_SESSION_ID: session,
  })
  assert.equal(outcome.exitCode, 0, outcome.stderr)
  assert.doesNotMatch(outcome.stderr ?? "", /not approved/)
})

test("the store refuses the writer that read the record first, and the change is merged", async () => {
  const store = new MemoryStore()
  const engine = new RequestContractEngine(store)
  const record = await engine.recordPrompt({ session: "ses_cas", prompt: "write" })

  const first = await store.getMessage(record.id)
  const second = await store.getMessage(record.id)
  assert.ok(first?.rev && second?.rev)

  await store.putMessageIfMatch({ ...first.value, paths: ["one.ts"] }, first.rev)
  // The second writer read the record before the first one wrote: its write is refused.
  await assert.rejects(
    () => store.putMessageIfMatch({ ...second.value, paths: ["two.ts"] }, second.rev),
    (err: unknown) => err instanceof ConflictError,
  )

  // Two writers that read the same revision: the second one merges into the fresh record.
  const racing = racingStore(store)
  const seed = await racing.getMessage(record.id)
  assert.ok(seed)
  await Promise.all([
    mutateMessageRecord(racing, record.id, (fresh) => {
      fresh.paths = [...(fresh.paths ?? []), "three.ts"]
      return true
    }),
    mutateMessageRecord(racing, record.id, (fresh) => {
      fresh.paths = [...(fresh.paths ?? []), "four.ts"]
      return true
    }),
  ])
  const merged = await store.getMessage(record.id)
  assert.deepEqual([...(merged?.value.paths ?? [])].sort(), ["four.ts", "one.ts", "three.ts"])
})

test("the paths of a shell command name the files it touches", () => {
  // A redirection into a variable that the command does not set names no file.
  assert.deepEqual(extractWrittenPaths("bash", { command: 'echo hi > "$EX.tmp"' }), [])
  // A redirection into a variable the command sets names the file the variable holds.
  assert.deepEqual(extractWrittenPaths("bash", { command: 'EX=out.txt; echo hi > "$EX"' }), ["out.txt"])
  // A move touches the file it takes and the file it puts.
  assert.deepEqual(extractWrittenPaths("bash", { command: "mv old.txt new.txt" }), ["old.txt", "new.txt"])
  // A write of the edit tool names the file it wrote.
  assert.deepEqual(extractWrittenPaths("write", { filePath: "/tmp/opencode/note.md" }), [
    "/tmp/opencode/note.md",
  ])
})
