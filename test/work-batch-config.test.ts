/**
 * The tests of the rules that choose the model of a batch task.
 *
 * A marking that names no model takes the model of the first rule that names the project of
 * the task, else the default model of the configuration (SRQ-RAT-160). A configuration that
 * names neither refuses the marking and says which key sets the default.
 *
 * Every test writes a configuration of its own: the configuration of the machine belongs to
 * the person who runs the tests.
 */
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { seedBatchFocusCatalog } from "./seed-focus-catalog.js"

seedBatchFocusCatalog()
import {
  chooseBatchModel,
  configPath,
  loadConfig,
  MemoryStore,
  parseBatchConfig,
  saveConfig,
} from "../src/index.js"
import { parseMarkedJson, runCliCapture } from "./work-cli-helpers.js"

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
	t.after(() => rmSync(dir, { recursive: true, force: true }))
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
