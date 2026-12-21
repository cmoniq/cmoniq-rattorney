import test from "node:test"
import assert from "node:assert/strict"
import { MemoryStore } from "../src/index.js"
import { runCli } from "../src/cli/main.js"
import { captureStreams } from "./cli-capture.js"

/** Run the CLI against a store of the caller, and keep what it printed to stderr. */
async function runCliInStore(argv: string[], store: MemoryStore): Promise<{ code: number; stderr: string }> {
  const capture = captureStreams()
  try {
    const code = await runCli(argv, store)
    return { code, stderr: capture.stderr.join("") }
  } finally {
    capture.restore()
  }
}

test("dropping the inc: prefix on incident show names the full id and the exact command out", async () => {
  const store = new MemoryStore()
  await runCliInStore(["incident", "open", "--project", "rattorney", "--title", "Prefix drop", "--severity", "low"], store)
  const [created] = await store.listIncidents()
  const bare = created.value.id.replace(/^inc:/, "")
  const { code, stderr } = await runCliInStore(["incident", "show", bare], store)
  assert.equal(code, 1)
  assert.equal(
    stderr,
    [
      `REFUSED: no incident ${bare} was found.`,
      "Looked in the incidents of this store.",
      `The nearest is ${created.value.id}.`,
      `  rattorney incident show ${created.value.id}`,
      "",
    ].join("\n"),
  )
})

test("dropping the inc: prefix on incident update names the full incident id", async () => {
  const store = new MemoryStore()
  await runCliInStore(["incident", "open", "--project", "rattorney", "--title", "Prefix drop", "--severity", "low"], store)
  const [created] = await store.listIncidents()
  const bare = created.value.id.replace(/^inc:/, "")
  const { code, stderr } = await runCliInStore(["incident", "update", bare, "--status", "investigating"], store)
  assert.equal(code, 1)
  assert.equal(
    stderr,
    [
      `REFUSED: no incident ${bare} was found.`,
      "Looked in the incidents of this store.",
      `The nearest is ${created.value.id}.`,
      "",
    ].join("\n"),
  )
})

test("dropping the task: prefix on task show names the full id and the exact command out", async () => {
  const store = new MemoryStore()
  await runCliInStore(["task", "create", "--project", "rattorney", "--title", "Prefix task"], store)
  const [created] = await store.listTasks()
  const bare = created.value.id.replace(/^task:/, "")
  const { code, stderr } = await runCliInStore(["task", "show", bare], store)
  assert.equal(code, 1)
  assert.equal(
    stderr,
    [
      `REFUSED: no task ${bare} was found.`,
      "Looked in the tasks of this store.",
      `The nearest is ${created.value.id}.`,
      `  rattorney task show ${created.value.id}`,
      "",
    ].join("\n"),
  )
})

test("dropping the mem_ prefix on memory show names the full id and the exact command out", async () => {
  const store = new MemoryStore()
  await runCliInStore(["memory", "add", "--title", "Prefix lesson", "--body", "Keep prefixes."], store)
  const [created] = await store.listMemories()
  const bare = created.value.id.replace(/^mem_/, "")
  const { code, stderr } = await runCliInStore(["memory", "show", bare], store)
  assert.equal(code, 1)
  assert.equal(
    stderr,
    [
      `REFUSED: no memory ${bare} was found.`,
      "Looked in the memories of this store.",
      `The nearest is ${created.value.id}.`,
      `  rattorney memory show ${created.value.id}`,
      "",
    ].join("\n"),
  )
})
