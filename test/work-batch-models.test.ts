/**
 * The tests of the models that a batch task may name.
 *
 * The marking of a batch task asks quotapus which models it serves (SRQ-RAT-158): the answer
 * of quotapus is the truth of the moment, and the registry of the tools of the machine is what
 * quotapus last wrote down - a list that may be outdated.
 *
 * Every test asks a quotapus of its own and reads a registry of its own: the quotapus of the
 * machine and the registry of the machine belong to the person who runs the tests.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { createServer } from "node:http"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { checkBatchModel, MemoryStore, type ServedModelsReading } from "../src/index.js"
import { runCliCapture } from "./work-cli-helpers.js"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"

seedBatchFocusCatalog()

const SERVED = ["MiniMax-M4", "minimax-m3.1-flash"]

/** The address where nothing listens - the quotapus of the machine is not asked there. */
const NO_QUOTAPUS = "http://127.0.0.1:9"

/**
 * Write a registry of the tools of the machine.
 *
 * @param dir the directory of the test.
 * @param models the models that quotapus serves, or undefined when it serves none.
 * @returns the path of the registry.
 */
function writeRegistry(dir: string, models?: readonly string[]): string {
	const path = join(dir, "cmoniq-tools.json")
	const tools: Record<string, unknown> = {}
	if (models !== undefined) {
		tools["quotapus"] = { package: "@cmoniq/cmoniq-quotapus", models }
	}
	writeFileSync(path, JSON.stringify({ version: 1, tools }))
	return path
}

/** A quotapus of the test: it answers with the models it serves and remembers what it was asked. */
interface QuotapusOfTest {
	/** The address of the quotapus of the test. */
	url: string
	/** The paths the quotapus of the test was asked for. */
	asked: string[]
	/** Stop the quotapus of the test. */
	stop: () => Promise<void>
}

/**
 * Start a quotapus that answers with the models it is given.
 *
 * @param models the models the quotapus of the test serves.
 * @returns the quotapus of the test.
 */
async function startQuotapus(models: readonly string[]): Promise<QuotapusOfTest> {
	const asked: string[] = []
	const server = createServer((req, res) => {
		asked.push(req.url ?? "")
		res.writeHead(200, { "content-type": "application/json" })
		res.end(JSON.stringify({ data: models.map((id) => ({ id })) }))
	})
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve))
	const address = server.address()
	const port = typeof address === "object" && address !== null ? address.port : 0
	return {
		url: `http://127.0.0.1:${port}`,
		asked,
		stop: () => new Promise<void>((resolve) => server.close(() => resolve())),
	}
}

/** The reading of a quotapus that does not answer. */
const NO_ANSWER: ServedModelsReading = { state: "unknown", reason: "the connection was refused" }

test("the marking asks quotapus which models it serves and takes a served model", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "rattorney-models-"))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	process.env.CMONIQ_TOOLS_FILE = writeRegistry(dir, SERVED)
	const quotapus = await startQuotapus(SERVED)
	t.after(() => quotapus.stop())
	process.env.RATTORNEY_QUOTAPUS_URL = quotapus.url
	const store = new MemoryStore()

	const created = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task of a served model",
			"--batch-model",
			"minimax-m3.1-flash",
			"--room-estimate",
			"0.2",
			"--task-focus",
			JSON.stringify([{ label: "Implement", profile: "batch-implement" }]),
		],
		store,
	)
	assert.equal(created.code, 0, created.err)
	assert.deepEqual(quotapus.asked, ["/v1/models"])
})

test("a model that quotapus does not serve is refused and the served models are named", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "rattorney-models-"))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	process.env.CMONIQ_TOOLS_FILE = writeRegistry(dir, SERVED)
	const quotapus = await startQuotapus(SERVED)
	t.after(() => quotapus.stop())
	process.env.RATTORNEY_QUOTAPUS_URL = quotapus.url
	const store = new MemoryStore()

	const refused = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task of an unknown model",
			"--batch-model",
			"gpt-9",
			"--room-estimate",
			"0.2",
		],
		store,
	)
	assert.notEqual(refused.code, 0)
	assert.match(refused.err, /gpt-9/)
	assert.match(refused.err, /MiniMax-M4/)
	assert.match(refused.err, /minimax-m3\.1-flash/)
})

test("a quotapus that does not answer checks the model against the registry and warns that it may be outdated", async () => {
	const check = await checkBatchModel(
		"minimax-m3.1-flash",
		async () => NO_ANSWER,
		() => SERVED,
	)
	assert.equal(check.ok, true)
	assert.match(check.warning ?? "", /outdated/)
})

test("a model that the registry does not name is refused even when quotapus does not answer", async () => {
	const check = await checkBatchModel(
		"gpt-9",
		async () => NO_ANSWER,
		() => SERVED,
	)
	assert.equal(check.ok, false)
	if (check.ok) return
	assert.match(check.detail, /gpt-9/)
	assert.match(check.detail, /MiniMax-M4/)
	assert.match(check.warning ?? "", /outdated/)
})

test("a model that neither quotapus nor the registry names is marked with a warning", async () => {
	const check = await checkBatchModel(
		"gpt-9",
		async () => NO_ANSWER,
		() => undefined,
	)
	assert.equal(check.ok, true)
	assert.match(check.warning ?? "", /could not be checked/)
})

test("the command line checks the model against the registry when quotapus does not answer", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "rattorney-models-"))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	process.env.CMONIQ_TOOLS_FILE = writeRegistry(dir, SERVED)
	process.env.RATTORNEY_QUOTAPUS_URL = NO_QUOTAPUS
	const store = new MemoryStore()

	const refused = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task of an unknown model",
			"--batch-model",
			"gpt-9",
			"--room-estimate",
			"0.2",
		],
		store,
	)
	assert.notEqual(refused.code, 0)
	assert.match(refused.err, /gpt-9/)
	assert.match(refused.err, /MiniMax-M4/)

	const accepted = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task of a recorded model",
			"--batch-model",
			"minimax-m3.1-flash",
			"--room-estimate",
			"0.2",
			"--task-focus",
			JSON.stringify([{ label: "Implement", profile: "batch-implement" }]),
		],
		store,
	)
	assert.equal(accepted.code, 0, accepted.err)
	assert.match(accepted.err, /outdated/)
})

test("a batch task is marked with any model when neither quotapus nor the registry names one", async (t) => {
	const dir = mkdtempSync(join(tmpdir(), "rattorney-models-"))
	t.after(() => rmSync(dir, { recursive: true, force: true }))
	process.env.CMONIQ_TOOLS_FILE = writeRegistry(dir)
	process.env.RATTORNEY_QUOTAPUS_URL = NO_QUOTAPUS
	const store = new MemoryStore()

	const marked = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task of an unchecked model",
			"--batch-model",
			"gpt-9",
			"--room-estimate",
			"0.2",
			"--task-focus",
			JSON.stringify([{ label: "Implement", profile: "batch-implement" }]),
		],
		store,
	)
	assert.equal(marked.code, 0, marked.err)
	assert.match(marked.err, /could not be checked/)
})
