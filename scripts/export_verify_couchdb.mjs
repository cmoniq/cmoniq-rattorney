#!/usr/bin/env node
/**
 * export_verify_couchdb.mjs — move the five rattorney databases to the remote server, and prove it.
 *
 * The remote server holds the records of the agent's sessions. The move is a logical export of the
 * five databases of the local store, an import of those documents into the remote server's
 * `rattorney-couchdb`, and a comparison that says whether the remote server holds the same
 * documents as the source. Nothing is deleted: the local store stays the authoritative one
 * until the cutover, and the export files are scratch that leaves with the run.
 *
 * The database of the remote server is private: the import and the verification go through the
 * container itself (`docker exec`), so port 5984 is never published and no tunnel is opened.
 *
 * The canonical form of a document and the two checksums are the same definition as the one
 * of the remote server's `tools/couchdb_logical_export.py`: the documents ordered by their id, the
 * canonical JSON of every document without its revision, and the byte stream of the bodies.
 *
 * Usage:
 *   node scripts/export_verify_couchdb.mjs export  [--out DIR] [--db NAME]...
 *   node scripts/export_verify_couchdb.mjs import  --bundle DIR
 *   node scripts/export_verify_couchdb.mjs verify  --bundle DIR
 *   node scripts/export_verify_couchdb.mjs migrate [--out DIR] [--keep]
 *   node scripts/export_verify_couchdb.mjs checksum --file FILE
 *
 * The environment carries the places and the ways in:
 *   RATTORNEY_CONFIG          the store configuration (default ~/.config/rattorney/config.json)
 *   RATTORNEY_COUCHDB_URL     the source database (default: the URL of the configuration)
 *   RATTORNEY_COUCHDB_USER    the source user (default: the user of the configuration)
 *   RATTORNEY_COUCHDB_PASSWORD the source password (default: the password of the configuration)
 *   RATTORNEY_SSH_HOST        the target SSH host (required for import/verify/migrate)
 *   RATTORNEY_SSH_USER        the account on the remote server (default agent)
 *   RATTORNEY_SSH_KEY         the key of the account (default ~/.ssh/id_ed25519_opencode_agent)
 *   RATTORNEY_SSH_SUDO        the sudo the remote server's docker socket needs (default "sudo -n")
 *   RATTORNEY_BOARD_CONTAINER the database container on the remote server (default rattorney-couchdb)
 *   RATTORNEY_EXPORT_TMPDIR   where the scratch bundle is written (default <tmp>/opencode)
 */
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"

const DEFAULT_DATABASES = {
	requests_db: "rattorney_requests",
	approvals_db: "rattorney_approvals",
	tasks_db: "rattorney_tasks",
	incidents_db: "rattorney_incidents",
	memories_db: "rattorney_memories",
}

/** Parse the command line into a command and its options. */
function parseArgs(argv) {
	const options = { databases: [], keep: false, json: false }
	const command = argv[0]
	if (!command) throw new Error("a command is needed")
	for (let i = 1; i < argv.length; i++) {
		const arg = argv[i]
		if (arg === "--out") options.out = argv[++i]
		else if (arg.startsWith("--out=")) options.out = arg.slice("--out=".length)
		else if (arg === "--bundle") options.bundle = argv[++i]
		else if (arg.startsWith("--bundle=")) options.bundle = arg.slice("--bundle=".length)
		else if (arg === "--file") options.file = argv[++i]
		else if (arg.startsWith("--file=")) options.file = arg.slice("--file=".length)
		else if (arg === "--db") options.databases.push(argv[++i])
		else if (arg.startsWith("--db=")) options.databases.push(arg.slice("--db=".length))
		else if (arg === "--keep") options.keep = true
		else if (arg === "--json") options.json = true
		else if (arg === "--help" || arg === "-h") options.help = true
		else throw new Error(`unknown argument: ${arg}`)
	}
	return { command, options }
}

/**
 * Read the store configuration.
 *
 * The file is the one the tool writes itself: a JSON document whose `store` object holds
 * the keys of the store. It is parsed here rather than through the config library, so that
 * this script runs from a checkout without its dependencies installed.
 */
function readStoreConfig(path) {
	if (!existsSync(path)) return {}
	const document = JSON.parse(readFileSync(path, "utf8"))
	return document.store ?? {}
}

/**
 * Return the canonical JSON text of a value: the keys sorted, no whitespace.
 *
 * Finite numbers (including fractional floats such as batch roomEstimate 0.1) are
 * formatted using ECMAScript Number::toString (RFC 8785 JCS); the remote server's Python
 * exporter implements the exact same formatting so both sides produce identical hashes.
 */
function canonicalJson(value) {
	if (value === null) return "null"
	if (typeof value === "boolean") return value ? "true" : "false"
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new Error("a non-finite number cannot be canonicalised")
		if (Object.is(value, -0)) return "0"
		return JSON.stringify(value)
	}
	if (typeof value === "string") return JSON.stringify(value)
	if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`
	if (typeof value === "object") {
		const keys = Object.keys(value).sort(compareCodePoints)
		return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`
	}
	throw new Error(`cannot canonicalise a ${typeof value}`)
}

/** Compare two strings by their code points, so that the order does not depend on the encoding. */
function compareCodePoints(left, right) {
	const a = Array.from(left)
	const b = Array.from(right)
	const length = Math.min(a.length, b.length)
	for (let i = 0; i < length; i++) {
		const difference = a[i].codePointAt(0) - b[i].codePointAt(0)
		if (difference !== 0) return difference
	}
	return a.length - b.length
}

/** Return the document of a row of an `_all_docs` payload. */
function documentOf(row) {
	if (row.doc && typeof row.doc === "object") return row.doc
	if (row.value && typeof row.value === "object") return row.value
	return {}
}

/** Return the id of a document, from the row or from the document itself. */
function documentId(row, doc) {
	for (const candidate of [row.id, row.key, doc._id]) {
		if (typeof candidate === "string") return candidate
	}
	throw new Error("a row without an id cannot be canonicalised")
}

/**
 * Return the record rows of a payload ordered by the id, compared as UTF-8 bytes.
 *
 * The index documents are left out: their salt belongs to the database instance that
 * created them, so two databases that hold the same records never hold the same index
 * documents, and a checksum over them would compare two salts.
 */
function sortedRows(rows) {
	const records = rows.filter((row) => !documentId(row, documentOf(row)).startsWith("_design/"))
	return [...records].sort((left, right) => {
		const a = Buffer.from(documentId(left, documentOf(left)), "utf8")
		const b = Buffer.from(documentId(right, documentOf(right)), "utf8")
		return Buffer.compare(a, b)
	})
}

/** Return the count and the two checksums of a set of rows. */
function computeChecksums(rows) {
	const records = sortedRows(rows)
	const documentParts = []
	const bodyParts = []
	for (const row of records) {
		const doc = documentOf(row)
		const id = documentId(row, doc)
		const withoutRevision = {}
		for (const [key, value] of Object.entries(doc)) {
			if (key !== "_rev") withoutRevision[key] = value
		}
		documentParts.push(Buffer.from(`${id}\n${canonicalJson(withoutRevision)}\n`, "utf8"))
		const body = typeof doc.body === "string" ? doc.body : ""
		bodyParts.push(Buffer.from(`${body}\n`, "utf8"))
	}
	return {
		count: records.length,
		docs_sha256: createHash("sha256").update(Buffer.concat(documentParts)).digest("hex"),
		body_sha256: createHash("sha256").update(Buffer.concat(bodyParts)).digest("hex"),
	}
}

/** Return the `_bulk_docs` payload of a set of rows: the documents without their revision. */
function bulkPayload(rows) {
	return {
		docs: sortedRows(rows).map((row) => {
			const doc = documentOf(row)
			const withoutRevision = { ...doc, _id: documentId(row, doc) }
			delete withoutRevision._rev
			return withoutRevision
		}),
	}
}

/** Report whether a name is safe to put into a remote command line. */
function isSafeName(name) {
	return typeof name === "string" && /^[A-Za-z0-9._-]+$/.test(name)
}

/** Return the authorization header of the local store. */
function localAuthHeader(user, password) {
	return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`
}

/** Fetch a database of the local store and return its rows. */
async function fetchLocalDatabase(url, user, password, database) {
	// connection: outside — CouchDB
	const response = await fetch(`${url}/${database}/_all_docs?include_docs=true`, {
		headers: { Authorization: localAuthHeader(user, password) },
	})
	if (!response.ok) {
		throw new Error(`the local database ${database} answered ${response.status} ${response.statusText}`)
	}
	const payload = await response.json()
	if (!payload || !Array.isArray(payload.rows)) {
		throw new Error(`the local database ${database} did not answer a document list`)
	}
	return payload.rows
}

/** Run a command on the remote server over SSH and return its output. */
function sshRun(remoteCommand, input) {
	const key = process.env.RATTORNEY_SSH_KEY || join(homedir(), ".ssh", "id_ed25519_opencode_agent")
	const host = process.env.RATTORNEY_SSH_HOST?.trim()
	if (!host) throw new Error("RATTORNEY_SSH_HOST must be set to the target SSH host (for example 192.0.2.10)")
	const user = process.env.RATTORNEY_SSH_USER || "agent"
	const result = spawnSync(
		"ssh",
		["-i", key, "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", `${user}@${host}`, remoteCommand],
		{ input: input ?? undefined, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 },
	)
	if (result.error) throw new Error(`the remote server did not answer: ${result.error.message}`)
	if (result.status !== 0) {
		throw new Error(`the remote server refused: ${result.stderr.trim() || `exit ${result.status}`}`)
	}
	return result.stdout
}

/** Return the remote command that reads a database out of the remote server's container. */
function boardFetchCommand(database) {
	if (!isSafeName(database)) throw new Error(`unsafe database name: ${database}`)
	const sudo = process.env.RATTORNEY_SSH_SUDO ?? "sudo -n"
	const container = process.env.RATTORNEY_BOARD_CONTAINER || "rattorney-couchdb"
	return `${sudo} docker exec ${container} sh -c 'curl -sS -u "$COUCHDB_USER:$COUCHDB_PASSWORD" "http://127.0.0.1:5984/$1/_all_docs?include_docs=true"' _ ${database}`
}

/** Return the remote command that writes documents into a database of the remote server. */
function boardBulkCommand(database) {
	if (!isSafeName(database)) throw new Error(`unsafe database name: ${database}`)
	const sudo = process.env.RATTORNEY_SSH_SUDO ?? "sudo -n"
	const container = process.env.RATTORNEY_BOARD_CONTAINER || "rattorney-couchdb"
	return `${sudo} docker exec -i ${container} sh -c 'curl -sS -u "$COUCHDB_USER:$COUCHDB_PASSWORD" -H "Content-Type: application/json" --data-binary @- -X POST "http://127.0.0.1:5984/$1/_bulk_docs"' _ ${database}`
}

/** Return the remote command that creates a database on the remote server when it does not exist. */
function boardCreateCommand(database) {
	if (!isSafeName(database)) throw new Error(`unsafe database name: ${database}`)
	const sudo = process.env.RATTORNEY_SSH_SUDO ?? "sudo -n"
	const container = process.env.RATTORNEY_BOARD_CONTAINER || "rattorney-couchdb"
	return `${sudo} docker exec ${container} sh -c 'curl -sS -o /dev/null -w "%{http_code}" -u "$COUCHDB_USER:$COUCHDB_PASSWORD" -X PUT "http://127.0.0.1:5984/$1"' _ ${database}`
}

/** Fetch a database of the remote server and return its rows. */
function boardFetchDatabase(database) {
	const raw = sshRun(boardFetchCommand(database))
	let payload
	try {
		payload = JSON.parse(raw)
	} catch {
		throw new Error(`the remote server's database ${database} did not answer a document list`)
	}
	if (!payload || !Array.isArray(payload.rows)) {
		throw new Error(`the remote server's database ${database} did not answer a document list`)
	}
	return payload.rows
}

/** Write documents into a database of the remote server. */
function boardImportDocuments(database, docs) {
	const raw = sshRun(boardBulkCommand(database), JSON.stringify({ docs }))
	let results
	try {
		results = JSON.parse(raw)
	} catch {
		throw new Error(`the remote server's database ${database} did not answer the write`)
	}
	const errors = Array.isArray(results) ? results.filter((result) => result && result.error) : []
	if (errors.length > 0) {
		const first = errors[0]
		throw new Error(`the remote server refused ${errors.length} document(s) of ${database}: ${first.error} ${first.reason ?? ""}`.trim())
	}
	return Array.isArray(results) ? results.length : 0
}

/**
 * Return the documents of a bundle that the remote server does not hold yet.
 *
 * A document that the remote server already holds with the same content is left alone: the
 * migration may run again, and a run that writes the same document twice is a run that
 * fails on the second attempt. A document that the remote server holds with a different content
 * is written again, with the revision the remote server knows: the local store is the
 * authoritative one until the cutover, and a record that moved on there is newer than the
 * copy the remote server holds. Nothing is deleted - a document that the remote server holds and the
 * source does not is left on the remote server.
 */
function selectDocumentsToWrite(database, rows) {
	const existing = new Map()
	for (const row of boardFetchDatabase(database)) {
		const doc = documentOf(row)
		existing.set(documentId(row, doc), { rev: doc._rev, canonical: canonicalJson(withoutRevision(doc)) })
	}
	const docs = []
	let unchanged = 0
	for (const row of sortedRows(rows)) {
		const doc = documentOf(row)
		const id = documentId(row, doc)
		const current = existing.get(id)
		if (current && current.canonical === canonicalJson(withoutRevision(doc))) {
			unchanged += 1
			continue
		}
		const payload = withoutRevision(doc)
		payload._id = id
		if (current && current.rev) payload._rev = current.rev
		docs.push(payload)
	}
	return { docs, unchanged }
}

/** Return the canonical form of a document: without its revision. */
function withoutRevision(doc) {
	const copy = {}
	for (const [key, value] of Object.entries(doc)) {
		if (key !== "_rev") copy[key] = value
	}
	return copy
}

/** Return the source of the export: the URL and the credentials of the local store. */
function resolveSource(config) {
	const url = (process.env.RATTORNEY_COUCHDB_URL || config.url || "http://127.0.0.1:5984").replace(/\/+$/, "")
	const user = process.env.RATTORNEY_COUCHDB_USER ?? config.username ?? ""
	const credential = process.env.RATTORNEY_COUCHDB_PASSWORD ?? config.password ?? ""
	return { url, user, credential }
}

/** Return the databases the export covers: the five of the agent, unless the caller names others. */
function resolveDatabases(config, requested) {
	if (requested.length > 0) return requested
	return Object.keys(DEFAULT_DATABASES).map((key) => config[key] || DEFAULT_DATABASES[key])
}

/** Write the bundle of the local store and return its manifest. */
async function exportBundle(directory, databases, source) {
	mkdirSync(directory, { recursive: true })
	const manifest = { exported_at: new Date().toISOString(), source: source.url, databases: {} }
	for (const database of databases) {
		const rows = await fetchLocalDatabase(source.url, source.user, source.credential, database)
		writeFileSync(join(directory, `${database}.json`), JSON.stringify({ rows }))
		manifest.databases[database] = computeChecksums(rows)
	}
	writeFileSync(join(directory, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
	return manifest
}

/** Read the manifest of a bundle. */
function readManifest(directory) {
	const path = join(directory, "manifest.json")
	if (!existsSync(path)) throw new Error(`the bundle ${directory} has no manifest`)
	return JSON.parse(readFileSync(path, "utf8"))
}

/** Read the rows of a database out of a bundle. */
function readBundleRows(directory, database) {
	const path = join(directory, `${database}.json`)
	if (!existsSync(path)) throw new Error(`the bundle ${directory} holds no ${database}`)
	const payload = JSON.parse(readFileSync(path, "utf8"))
	if (!payload || !Array.isArray(payload.rows)) throw new Error(`the bundle's ${database} is not a document list`)
	return payload.rows
}

/** Import every database of a bundle into the remote server and report what was written. */
function importBundle(directory) {
	const manifest = readManifest(directory)
	const report = {}
	for (const database of Object.keys(manifest.databases)) {
		const rows = readBundleRows(directory, database)
		const { docs, unchanged } = selectDocumentsToWrite(database, rows)
		let written = 0
		if (docs.length > 0) {
			sshRun(boardCreateCommand(database))
			written = boardImportDocuments(database, docs)
		}
		report[database] = { written, unchanged }
	}
	return report
}

/** Print what the import did with every database. */
function printImportReport(report) {
	for (const [database, entry] of Object.entries(report)) {
		process.stdout.write(`${database}: ${entry.written} documents written, ${entry.unchanged} were already the same\n`)
	}
}

/** Compare the remote server with a bundle and return the differences. */
function verifyBundle(directory) {
	const manifest = readManifest(directory)
	const differences = []
	const report = {}
	for (const database of Object.keys(manifest.databases)) {
		const expected = manifest.databases[database]
		const actual = computeChecksums(boardFetchDatabase(database))
		report[database] = { expected, actual }
		for (const key of ["count", "docs_sha256", "body_sha256"]) {
			if (expected[key] !== actual[key]) {
				differences.push(`${database}: ${key} ${expected[key]} != ${actual[key]}`)
			}
		}
	}
	return { differences, report }
}

/** Print the report of a comparison. */
function printReport(report) {
	for (const [database, entry] of Object.entries(report)) {
		const same = entry.expected.docs_sha256 === entry.actual.docs_sha256
		process.stdout.write(
			`${database}: ${entry.actual.count} documents, ${same ? "identical" : "DIFFERENT"} ` +
				`(docs ${entry.actual.docs_sha256}, body ${entry.actual.body_sha256})\n`,
		)
	}
}

/** Run the command the command line names and return the exit code. */
async function main(argv) {
	const { command, options } = parseArgs(argv)
	if (options.help) {
		process.stdout.write("see the header of this file for the usage\n")
		return 0
	}
	const configPath =
		process.env.RATTORNEY_CONFIG || join(homedir(), ".config", "rattorney", "config.json")
	const config = readStoreConfig(configPath)
	const source = resolveSource(config)
	const databases = resolveDatabases(config, options.databases)

	if (command === "checksum") {
		if (!options.file) throw new Error("checksum needs --file")
		const payload = JSON.parse(readFileSync(options.file, "utf8"))
		process.stdout.write(`${JSON.stringify(computeChecksums(payload.rows ?? payload))}\n`)
		return 0
	}

	if (command === "export") {
		const directory = resolve(options.out || join(tmpdir(), "opencode", `rattorney-export-${Date.now()}`))
		const manifest = await exportBundle(directory, databases, source)
		process.stdout.write(`the bundle is in ${directory}\n`)
		for (const [database, checksums] of Object.entries(manifest.databases)) {
			process.stdout.write(`${database}: ${checksums.count} documents, ${checksums.docs_sha256}\n`)
		}
		return 0
	}

	if (command === "import") {
		if (!options.bundle) throw new Error("import needs --bundle")
		printImportReport(importBundle(resolve(options.bundle)))
		return 0
	}

	if (command === "verify") {
		if (!options.bundle) throw new Error("verify needs --bundle")
		const { differences, report } = verifyBundle(resolve(options.bundle))
		printReport(report)
		if (differences.length > 0) {
			console.error("the remote server does not hold the same documents as the source:")
			for (const difference of differences) console.error(`  ${difference}`)
			return 1
		}
		process.stdout.write("the remote server holds the same documents as the source\n")
		return 0
	}

	if (command === "migrate") {
		const directory = resolve(options.out || join(tmpdir(), "opencode", `rattorney-export-${Date.now()}`))
		const manifest = await exportBundle(directory, databases, source)
		process.stdout.write(`the bundle is in ${directory}\n`)
		printImportReport(importBundle(directory))
		const { differences, report } = verifyBundle(directory)
		printReport(report)
		if (differences.length > 0) {
			console.error("the remote server does not hold the same documents as the source:")
			for (const difference of differences) console.error(`  ${difference}`)
			return 1
		}
		process.stdout.write("the remote server holds the same documents as the source\n")
		if (!options.keep) {
			// The bundle holds the records of every session: it is scratch and leaves with the run.
			rmSync(directory, { recursive: true, force: true })
			process.stdout.write(`the scratch bundle ${directory} is removed\n`)
		}
		return 0
	}

	throw new Error(`unknown command: ${command}`)
}

try {
	process.exitCode = await main(process.argv.slice(2))
} catch (error) {
	console.error(`export_verify_couchdb: ${error instanceof Error ? error.message : String(error)}`)
	process.exitCode = 2
}
