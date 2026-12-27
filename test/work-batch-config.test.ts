import test, { after, before, describe } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createScopedBatchFocusCatalog, seedBatchFocusCatalog } from "./seed-focus-catalog.js"
import { checkBatchModel, chooseBatchModel, configPath, loadConfig, MemoryStore, parseBatchConfig, saveConfig, type ServedModelsReading } from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"
import { createServer } from "node:http"

// --- work-batch-config.test.ts ---
{
const MODEL_OF_THE_RULE = "MiniMax-M4"
const DEFAULT_MODEL = "minimax-m3.1-flash"
const BATCH_FOCUS_JSON = JSON.stringify([{ label: "Implement", profile: "batch-implement" }])

/**
 * Write a configuration of the test.
 *
 * @param t the test - the directory of the configuration is removed with it.
 * @param batch the `batch` section of the configuration.
 * @returns the directory of the configuration.
 */
function writeConfig(t: { after: (fn: () => void) => void }, batch?: Record<string, unknown>): string {
	const dir = mkdtempSync(join(tmpdir(), "rattorney-batch-config-"))
	const previousConfigDir = process.env.RATTORNEY_CONFIG_DIR
	t.after(() => {
		if (previousConfigDir === undefined) delete process.env.RATTORNEY_CONFIG_DIR
		else process.env.RATTORNEY_CONFIG_DIR = previousConfigDir
		rmSync(dir, { recursive: true, force: true })
	})
	process.env.RATTORNEY_CONFIG_DIR = dir
	const doc: Record<string, unknown> = { store: { backend: "local" } }
	if (batch !== undefined) doc["batch"] = batch
	writeFileSync(join(dir, "config.json"), JSON.stringify(doc, null, 2))
	return dir
}

test("a rule of the project chooses the model of a marking that names none", () => {
	const chosen = chooseBatchModel(
		"quotapus",
		{
			default_model: DEFAULT_MODEL,
			model_rules: [{ projects: ["quotapus", "taskybara"], model: MODEL_OF_THE_RULE }],
		},
		"/tmp/config.json",
	)
	assert.equal(chosen.ok, true)
	if (!chosen.ok) return
	assert.equal(chosen.model, MODEL_OF_THE_RULE)
})

test("a task of another project gets the default model of the configuration", () => {
	const chosen = chooseBatchModel(
		"rattorney",
		{
			default_model: DEFAULT_MODEL,
			model_rules: [{ projects: ["quotapus"], model: MODEL_OF_THE_RULE }],
		},
		"/tmp/config.json",
	)
	assert.equal(chosen.ok, true)
	if (!chosen.ok) return
	assert.equal(chosen.model, DEFAULT_MODEL)
})

test("a configuration without a default model refuses the marking and names the key", () => {
	const chosen = chooseBatchModel(
		"rattorney",
		{ model_rules: [{ projects: ["quotapus"], model: MODEL_OF_THE_RULE }] },
		"/tmp/config.json",
	)
	assert.equal(chosen.ok, false)
	if (chosen.ok) return
	assert.match(chosen.detail, /batch\.default_model/)
	assert.match(chosen.detail, /\/tmp\/config\.json/)
})

test("a rule without a project or without a model is refused at load and names its key", () => {
	const noProject = parseBatchConfig({ model_rules: [{ model: MODEL_OF_THE_RULE }] }, "batch")
	assert.equal(noProject.errors.length, 1)
	assert.match(noProject.errors[0] ?? "", /batch\.model_rules\[0\]\.projects/)

	const noModel = parseBatchConfig({ model_rules: [{ projects: ["quotapus"] }] }, "batch")
	assert.equal(noModel.errors.length, 1)
	assert.match(noModel.errors[0] ?? "", /batch\.model_rules\[0\]\.model/)

	const noDefault = parseBatchConfig({ default_model: "  " }, "batch")
	assert.equal(noDefault.errors.length, 1)
	assert.match(noDefault.errors[0] ?? "", /batch\.default_model/)
})

test("the command line marks a task with the model of the rule of its project", async (t) => {
	seedBatchFocusCatalog(t)
	writeConfig(t, {
		default_model: DEFAULT_MODEL,
		model_rules: [{ projects: ["demo"], model: MODEL_OF_THE_RULE }],
	})
	const store = new MemoryStore()

	const created = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task without a model",
			"--room-estimate",
			"0.2",
			"--task-focus",
			BATCH_FOCUS_JSON,
		],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const id = (parseMarkedJson(created.out) as { id: string }).id
	assert.equal((await store.getTask(id))?.value.batch?.model, MODEL_OF_THE_RULE)
})

test("the command line keeps the model that the marking names", async (t) => {
	seedBatchFocusCatalog(t)
	writeConfig(t, {
		default_model: DEFAULT_MODEL,
		model_rules: [{ projects: ["demo"], model: MODEL_OF_THE_RULE }],
	})
	const store = new MemoryStore()

	const created = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task with a model",
			"--batch-model",
			"a-model-of-its-own",
			"--room-estimate",
			"0.2",
			"--task-focus",
			BATCH_FOCUS_JSON,
		],
		store,
	)
	assert.equal(created.code, 0, created.err)
	const id = (parseMarkedJson(created.out) as { id: string }).id
	assert.equal((await store.getTask(id))?.value.batch?.model, "a-model-of-its-own")
})

test("the command line refuses a marking without a model when the configuration names no default", async (t) => {
	seedBatchFocusCatalog(t)
	writeConfig(t)
	const store = new MemoryStore()

	const refused = await runCliCapture(
		[
			"task",
			"create",
			"--project",
			"demo",
			"--title",
			"A batch task without a model",
			"--room-estimate",
			"0.2",
			"--task-focus",
			BATCH_FOCUS_JSON,
		],
		store,
	)
	assert.notEqual(refused.code, 0)
	assert.match(refused.err, /batch\.default_model/)
})

test("saveConfig keeps the section of the models", (t) => {
	const dir = writeConfig(t, {
		default_model: DEFAULT_MODEL,
		model_rules: [{ projects: ["demo"], model: MODEL_OF_THE_RULE }],
	})
	const env = { ...process.env, RATTORNEY_CONFIG_DIR: dir }
	const config = loadConfig(env)
	assert.equal(config.batch?.default_model, DEFAULT_MODEL)

	saveConfig(config, env)
	const written = JSON.parse(readFileSync(configPath(env), "utf8")) as {
		batch?: { default_model?: string }
	}
	assert.equal(written.batch?.default_model, DEFAULT_MODEL)
})
}

// --- work-batch-models.test.ts ---
describe("work-batch-models", () => {
const focusCatalog = createScopedBatchFocusCatalog()
before(() => focusCatalog.setup())
after(() => focusCatalog.teardown())

function withModelEnv(
	t: { after: (fn: () => void) => void },
	toolsFile: string,
	quotapusUrl: string,
): void {
	const prevTools = process.env.CMONIQ_TOOLS_FILE
	const prevUrl = process.env.RATTORNEY_QUOTAPUS_URL
	process.env.CMONIQ_TOOLS_FILE = toolsFile
	process.env.RATTORNEY_QUOTAPUS_URL = quotapusUrl
	t.after(() => {
		if (prevTools === undefined) delete process.env.CMONIQ_TOOLS_FILE
		else process.env.CMONIQ_TOOLS_FILE = prevTools
		if (prevUrl === undefined) delete process.env.RATTORNEY_QUOTAPUS_URL
		else process.env.RATTORNEY_QUOTAPUS_URL = prevUrl
	})
}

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
	const quotapus = await startQuotapus(SERVED)
	t.after(() => quotapus.stop())
	withModelEnv(t, writeRegistry(dir, SERVED), quotapus.url)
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
	const quotapus = await startQuotapus(SERVED)
	t.after(() => quotapus.stop())
	withModelEnv(t, writeRegistry(dir, SERVED), quotapus.url)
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
	withModelEnv(t, writeRegistry(dir, SERVED), NO_QUOTAPUS)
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
	withModelEnv(t, writeRegistry(dir), NO_QUOTAPUS)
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
})
