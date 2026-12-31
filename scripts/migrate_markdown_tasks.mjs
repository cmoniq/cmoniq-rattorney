#!/usr/bin/env node
/**
 * Import the Markdown task files of `07_agents_docs/tasks/{open,ongoing}` into `rattorney_tasks`.
 *
 * The Markdown files stay where they are: the script reads them and never deletes, moves or
 * `git rm`s anything. Retiring the folders is the developer's decision, after the backup of the
 * CouchDB databases is verified.
 *
 * The default is a dry run - nothing is written unless `--apply` is given. The id of a task
 * is derived from the file name (`task:<filename-stem>`), so a second run finds the task it
 * wrote before and leaves it alone.
 *
 * Usage:
 *   node scripts/migrate_markdown_tasks.mjs [--dir <tasks-dir>] [--apply] [--project <id>]
 */
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = resolve(SCRIPT_DIR, "..")
const DIST_ROOT = join(PROJECT_ROOT, "dist", "src")

// The compiled modules are loaded from their file URL: a plain path is not a valid specifier
// on every platform.
// connection: outside — the build of rattorney itself
const { CouchDBStore } = await import(pathToFileURL(join(DIST_ROOT, "store", "couchdb.js")).href)
// connection: outside — the build of rattorney itself
const { loadConfig } = await import(pathToFileURL(join(DIST_ROOT, "charter", "manager.js")).href)
// connection: outside — the build of rattorney itself
const { WORK_SCHEMA_VERSION } = await import(
	pathToFileURL(join(DIST_ROOT, "core", "work-model.js")).href
)

const TASK_STATUSES = ["open", "ongoing", "blocked", "closed", "declined"]
const SOURCE_DIRS = ["open", "ongoing"]

/** Parse the command line: `--dir`, `--apply`, `--dry-run`, `--project`, `--verbose`. */
function parseArgs(argv) {
	const flags = { apply: false, dryRun: true, verbose: false }
	let dir
	let project
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === "--apply") flags.apply = true
		else if (arg === "--dry-run") flags.dryRun = true
		else if (arg === "--verbose") flags.verbose = true
		else if (arg === "--dir") dir = argv[++i]
		else if (arg.startsWith("--dir=")) dir = arg.slice("--dir=".length)
		else if (arg === "--project") project = argv[++i]
		else if (arg.startsWith("--project=")) project = arg.slice("--project=".length)
		else if (arg === "--help" || arg === "-h") flags.help = true
		else throw new Error(`Unknown argument: ${arg}`)
	}
	return { flags, dir, project }
}

/** The directory that holds the `open/` and `ongoing/` folders of the task files. */
function resolveTasksDir(given) {
	const candidates = []
	if (given) candidates.push(resolve(given))
	// The repository of the script is the fallback: three levels up from `scripts/`.
	candidates.push(resolve(PROJECT_ROOT, "..", "..", "07_agents_docs", "tasks"))
	for (const candidate of candidates) {
		if (SOURCE_DIRS.some((name) => {
			try {
				return statSync(join(candidate, name)).isDirectory()
			} catch {
				return false
			}
		})) {
			return candidate
		}
	}
	throw new Error(
		`No task folders found. Looked for "open/" and "ongoing/" in: ${candidates.join(", ")}`,
	)
}

/** Strip the quotes of a YAML scalar. */
function unquote(value) {
	const trimmed = value.trim()
	if (trimmed.length >= 2) {
		const first = trimmed[0]
		const last = trimmed[trimmed.length - 1]
		if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
			return trimmed.slice(1, -1)
		}
	}
	return trimmed
}

/**
 * The YAML subset of the frontmatter: `key: value`, inline lists (`[a, b]`) and block
 * lists. A full YAML parser is not needed for the handful of keys the task files carry.
 */
function parseFrontmatter(lines) {
	const data = {}
	let listKey
	for (const line of lines) {
		if (!line.trim() || line.trim().startsWith("#")) continue
		const item = /^\s*-\s+(.*)$/.exec(line)
		if (item && listKey) {
			data[listKey].push(unquote(item[1]))
			continue
		}
		const pair = /^([A-Za-z0-9_-]+)\s*:\s*(.*)$/.exec(line)
		if (!pair) continue
		const key = pair[1]
		const raw = pair[2].trim()
		if (raw === "") {
			// An empty value opens a block list - unless the next line carries a value.
			data[key] = []
			listKey = key
			continue
		}
		listKey = undefined
		if (raw.startsWith("[") && raw.endsWith("]")) {
			data[key] = raw
				.slice(1, -1)
				.split(",")
				.map((entry) => unquote(entry))
				.filter(Boolean)
			continue
		}
		data[key] = unquote(raw)
	}
	return data
}

/** Split the file into its frontmatter and its body. */
function splitDocument(text) {
	const lines = text.split(/\r?\n/)
	if (lines[0]?.trim() !== "---") return { frontmatter: {}, body: text.trim() }
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---")
	if (end < 0) return { frontmatter: {}, body: text.trim() }
	return {
		frontmatter: parseFrontmatter(lines.slice(1, end)),
		body: lines.slice(end + 1).join("\n").trim(),
	}
}

/** The `## Verification` checklist of the file: the check texts and their marks. */
function parseVerification(body) {
	const lines = body.split(/\r?\n/)
	// The heading may carry a qualifier (`## Verification (Done When)`).
	const start = lines.findIndex((line) => /^##\s+verification\b/i.test(line.trim()))
	if (start < 0) return []
	const items = []
	for (const line of lines.slice(start + 1)) {
		if (/^#{1,2}\s/.test(line.trim())) break
		const item = /^\s*[-*]\s+\[([ xX~])\]\s*(.+?)\s*$/.exec(line)
		if (!item) continue
		const status = item[1].toLowerCase() === "x" ? "passed" : item[1] === "~" ? "skipped" : "pending"
		items.push({ check: item[2].trim(), status })
	}
	return items
}

/** The date of the file name prefix (`2026-11-27_...`), when it carries one. */
function dateFromStem(stem) {
	const match = /^(\d{4}-\d{2}-\d{2})/.exec(stem)
	return match ? match[1] : undefined
}

/** The title of the file: the frontmatter, else the first heading, else the file name. */
function parseTitle(frontmatter, body, stem) {
	const fromFrontmatter = typeof frontmatter.title === "string" ? frontmatter.title.trim() : ""
	if (fromFrontmatter) return fromFrontmatter
	const heading = /^#\s+(.+)$/m.exec(body)
	if (heading) return heading[1].trim()
	return stem.replace(/[_-]+/g, " ").trim()
}

/** The predecessors of the task: the `depends_on` list of the frontmatter. */
function parseDependsOn(frontmatter) {
	const raw = frontmatter.depends_on
	const entries = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(",") : []
	return entries.map((entry) => unquote(entry)).filter(Boolean)
}

/** The status of the task; an unknown status becomes `open`. */
function parseStatus(frontmatter, sourceDir) {
	const raw = typeof frontmatter.status === "string" ? frontmatter.status.trim().toLowerCase() : ""
	if (TASK_STATUSES.includes(raw)) return raw
	// The folder of the file is the fallback: a task in `ongoing/` is an ongoing one.
	return sourceDir === "ongoing" ? "ongoing" : "open"
}

/** Build the task of one Markdown file. The id is the file name - deterministic, always. */
function buildTask(file, project) {
	const text = readFileSync(file.path, "utf8")
	const { frontmatter, body } = splitDocument(text)
	const stem = file.stem
	const created = typeof frontmatter.created === "string" ? frontmatter.created.trim() : ""
	const createdAt = created
		? /^\d{4}-\d{2}-\d{2}$/.test(created)
			? `${created}T00:00:00.000Z`
			: new Date(created).toISOString()
		: dateFromStem(stem)
			? `${dateFromStem(stem)}T00:00:00.000Z`
			: statSync(file.path).mtime.toISOString()
	const chain = typeof frontmatter.chain === "string" ? frontmatter.chain.trim() : ""
	return {
		id: `task:${stem}`,
		schemaVersion: WORK_SCHEMA_VERSION,
		type: "task",
		title: parseTitle(frontmatter, body, stem),
		status: parseStatus(frontmatter, file.sourceDir),
		project:
			typeof frontmatter.project === "string" && frontmatter.project.trim()
				? frontmatter.project.trim()
				: project,
		...(chain ? { chain } : {}),
		blockedBy: parseDependsOn(frontmatter),
		verification: parseVerification(body),
		notes: [],
		commits: [],
		requestIds: [],
		body,
		createdAt,
		updatedAt: createdAt,
	}
}

/** Every Markdown file of the task folders. */
function collectFiles(tasksDir) {
	const files = []
	for (const sourceDir of SOURCE_DIRS) {
		let entries
		try {
			entries = readdirSync(join(tasksDir, sourceDir))
		} catch {
			continue
		}
		for (const entry of entries.sort()) {
			if (!entry.endsWith(".md")) continue
			const path = join(tasksDir, sourceDir, entry)
			if (!statSync(path).isFile()) continue
			files.push({ path, stem: entry.replace(/\.md$/, ""), sourceDir })
		}
	}
	return files
}

/** The fields the Markdown file owns - the fields a stored task is compared by. */
function ownedFields(task) {
	return JSON.stringify({
		title: task.title,
		project: task.project,
		chain: task.chain ?? "",
		status: task.status,
		blockedBy: [...task.blockedBy].sort(),
		verification: task.verification.map((item) => ({ check: item.check, status: item.status })),
		body: task.body,
	})
}

/** Whether the stored task was already worked on - then the file must not overwrite it. */
function isTouched(stored) {
	return Boolean(stored.claim) || stored.notes.length > 0 || stored.commits.length > 0
}

async function main() {
	const { flags, dir, project } = parseArgs(process.argv.slice(2))
	if (flags.help) {
		process.stdout.write(
			"Usage: node scripts/migrate_markdown_tasks.mjs [--dir <tasks-dir>] [--apply] [--project <id>]\n",
		)
		return 0
	}

	const tasksDir = resolveTasksDir(dir)
	const files = collectFiles(tasksDir)
	const tasks = files.map((file) => buildTask(file, project ?? "simon_ide"))

	process.stdout.write(`Tasks directory: ${tasksDir}\n`)
	process.stdout.write(`Parsed ${tasks.length} task(s) from ${SOURCE_DIRS.join(" and ")}.\n`)

	if (!flags.apply) {
		for (const task of tasks) {
			process.stdout.write(
				`  ${task.id} [${task.status}] ${task.title} - ${task.verification.length} check(s)\n`,
			)
		}
		process.stdout.write("Dry run: 0 writes. Use --apply to write the tasks to CouchDB.\n")
		return 0
	}

	const cfg = loadConfig()
	const store = new CouchDBStore({
		url: cfg.store.url,
		username: cfg.store.username,
		couchdbPassword: cfg.store.password,
		requestsDb: cfg.store.requests_db,
		approvalsDb: cfg.store.approvals_db,
		tasksDb: cfg.store.tasks_db,
		incidentsDb: cfg.store.incidents_db,
		timeoutMs: cfg.store.timeout_ms,
	})
	await store.init()

	let created = 0
	let updated = 0
	let skipped = 0
	for (const task of tasks) {
		const existing = await store.getTask(task.id)
		if (!existing) {
			await store.putTask(task)
			created += 1
			if (flags.verbose) process.stdout.write(`  created ${task.id}\n`)
			continue
		}
		if (isTouched(existing.value)) {
			skipped += 1
			if (flags.verbose) process.stdout.write(`  kept ${task.id} (already worked on)\n`)
			continue
		}
		if (ownedFields(existing.value) === ownedFields(task)) {
			skipped += 1
			if (flags.verbose) process.stdout.write(`  unchanged ${task.id}\n`)
			continue
		}
		const updatedTask = {
			...existing.value,
			title: task.title,
			project: task.project,
			...(task.chain ? { chain: task.chain } : {}),
			status: task.status,
			blockedBy: task.blockedBy,
			verification: task.verification,
			body: task.body,
			updatedAt: new Date().toISOString(),
		}
		await store.putTaskIfMatch(updatedTask, existing.rev)
		updated += 1
		if (flags.verbose) process.stdout.write(`  updated ${task.id}\n`)
	}

	process.stdout.write(
		`Applied: ${created} created, ${updated} updated, ${skipped} unchanged or kept.\n`,
	)
	process.stdout.write("The Markdown files stay untouched - retiring them is a decision of the developer.\n")
	return 0
}

try {
	process.exitCode = await main()
} catch (err) {
	console.error(err instanceof Error ? err.message : String(err))
	process.exitCode = 1
}
