/**
 * The helpers of the CLI tests.
 *
 * They live in their own module so that every test file that drives the command
 * line shares one way of running it: one capture of what the CLI printed, one
 * fake plugin context, one way to run the migration script.
 */
import { spawn } from "node:child_process"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { runCli, stripMarkLines, type Store } from "../src/index.js"
import { captureStreams } from "./cli-capture.js"

/**
 * Read the JSON payload of an output that carries the marks of the context.
 *
 * The commands write their marks around the payload, so a test that reads the payload
 * drops the mark lines first.
 *
 * NOTE: The result is `any` like the result of `JSON.parse`, so that a test reads the
 * fields of its payload without a cast at every place.
 * Convention broken: prefer an explicit type over `any`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function parseMarkedJson<T = any>(text: string): T {
	return JSON.parse(stripMarkLines(text)) as T
}

const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..")
export const MIGRATION_SCRIPT = join(PROJECT_ROOT, "scripts", "migrate_markdown_tasks.mjs")

export interface CliResult {
	code: number
	out: string
	err: string
}

/** Run the CLI and capture what it printed - the exit code alone says too little. */
export async function runCliCapture(argv: string[], store: Store): Promise<CliResult> {
	const capture = captureStreams()
	try {
		const code = await runCli(argv, store)
		return { code, out: capture.stdout.join(""), err: capture.stderr.join("") }
	} finally {
		capture.restore()
	}
}

/**
 * Run the migration script and wait for it.
 *
 * The script is spawned instead of run synchronously: the fake CouchDB lives in this
 * process, and a blocking call would stop its event loop from answering the child.
 */
export function runMigrationScript(
	args: string[],
	env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolveRun, rejectRun) => {
		const child = spawn(process.execPath, [MIGRATION_SCRIPT, ...args], { env })
		let stdout = ""
		let stderr = ""
		child.stdout.on("data", (chunk: Buffer) => {
			stdout += chunk.toString()
		})
		child.stderr.on("data", (chunk: Buffer) => {
			stderr += chunk.toString()
		})
		child.on("error", rejectRun)
		child.on("close", (code) => resolveRun({ code: code ?? 0, stdout, stderr }))
	})
}
