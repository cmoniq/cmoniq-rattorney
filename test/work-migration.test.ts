import test from "node:test"
import assert from "node:assert/strict"
import { createServer, type Server } from "node:http"
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { parseMarkedJson, runMigrationScript } from "./work-cli-helpers.js"
import { execFileSync } from "node:child_process"
import { fileURLToPath } from "node:url"

// --- work-migration.test.ts ---
{
interface FakeCouch {
	url: string
	/** The documents that were written - one PUT of a document counts as one write. */
	countWrites(): number
	/** Every request the server saw - a dry run must not reach the server at all. */
	countRequests(): number
	doc(db: string, id: string): Record<string, unknown> | undefined
	close(): Promise<void>
}

/** A CouchDB stand-in that keeps the documents in memory - the migration must stay hermetic. Proves TST-RAT-014, TST-RAT-082 — the system requirements whose proof this suite carries. */
async function startFakeCouch(): Promise<FakeCouch> {
	const docs = new Map<string, Record<string, unknown>>()
	let writes = 0
	let requests = 0

	const server: Server = createServer((req, res) => {
		requests += 1
		const url = new URL(req.url ?? "/", "http://127.0.0.1")
		const segments = url.pathname.split("/").filter(Boolean).map((part) => decodeURIComponent(part))
		const send = (status: number, data: unknown) => {
			res.writeHead(status, { "Content-Type": "application/json" })
			res.end(JSON.stringify(data))
		}
		if (req.method === "PUT" && segments.length === 1) {
			send(201, { ok: true })
			return
		}
		if (req.method === "POST" && segments[1] === "_index") {
			send(200, { ok: true, result: "created" })
			return
		}
		if (req.method === "POST" && segments[1] === "_find") {
			send(200, { docs: [...docs.values()] })
			return
		}
		if (segments.length === 2) {
			const key = `${segments[0]}/${segments[1]}`
			if (req.method === "GET") {
				const doc = docs.get(key)
				send(doc ? 200 : 404, doc ?? { error: "not_found" })
				return
			}
			if (req.method === "PUT") {
				const chunks: Buffer[] = []
				req.on("data", (chunk: Buffer) => chunks.push(chunk))
				req.on("end", () => {
					const body = parseMarkedJson(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>
					const existing = docs.get(key)
					if (existing && body._rev !== existing._rev) {
						send(409, { error: "conflict" })
						return
					}
					const rev = `1-${writes + 1}`
					docs.set(key, { ...body, _id: segments[1], _rev: rev })
					writes += 1
					send(201, { ok: true, id: segments[1], rev })
				})
				return
			}
		}
		send(404, { error: "not_found" })
	})

	await new Promise<void>((resolveListen) => server.listen(0, "127.0.0.1", () => resolveListen()))
	const address = server.address()
	const port = typeof address === "object" && address ? address.port : 0

	return {
		url: `http://127.0.0.1:${port}`,
		countWrites: () => writes,
		countRequests: () => requests,
		doc: (db, id) => docs.get(`${db}/${id}`),
		close: () =>
			new Promise<void>((resolveClose, rejectClose) =>
				server.close((err) => (err ? rejectClose(err) : resolveClose())),
			),
	}
}

test("the migration script reads the Markdown tasks, writes nothing on a dry run and stays idempotent", async (t) => {
	const tmp = mkdtempSync(join(tmpdir(), "rattorney-migration-"))
	t.after(() => rmSync(tmp, { recursive: true, force: true }))

	const tasksDir = join(tmp, "tasks")
	mkdirSync(join(tasksDir, "open"), { recursive: true })
	mkdirSync(join(tasksDir, "ongoing"), { recursive: true })
	writeFileSync(
		join(tasksDir, "open", "2026-11-27_example-task.md"),
		[
			"---",
			"status: open",
			"created: 2026-11-27",
			"title: Example task",
			"depends_on: task:2026-11-26_predecessor",
			"---",
			"",
			"# Example task",
			"",
			"The body of the example task.",
			"",
			"## Verification",
			"",
			"- [ ] first check",
			"- [x] second check",
			"",
		].join("\n"),
		"utf8",
	)
	writeFileSync(
		join(tasksDir, "ongoing", "2026-11-27_second-task.md"),
		[
			"---",
			"status: ongoing",
			"created: 2026-11-27",
			"---",
			"",
			"# Second task",
			"",
			"## Verification",
			"",
			"- [ ] only check",
			"",
		].join("\n"),
		"utf8",
	)

	const couch = await startFakeCouch()
	t.after(() => couch.close())

	// 1. The dry run is the default: it reports the tasks and writes nothing at all.
	const dryRun = await runMigrationScript(["--dir", tasksDir], {
		...process.env,
		RATTORNEY_COUCHDB_URL: couch.url,
		RATTORNEY_TASKS_DB: "tasks",
	})
	assert.equal(dryRun.code, 0, dryRun.stderr)
	assert.match(dryRun.stdout, /Parsed 2 task\(s\)/)
	assert.match(dryRun.stdout, /0 writes/)
	assert.equal(couch.countRequests(), 0)

	// 2. --apply writes both tasks to CouchDB.
	const db = "rattorney_migration_test"
	const applied = await runMigrationScript(["--dir", tasksDir, "--apply"], {
		...process.env,
		RATTORNEY_COUCHDB_URL: couch.url,
		RATTORNEY_TASKS_DB: db,
	})
	assert.equal(applied.code, 0, applied.stderr)
	assert.match(applied.stdout, /2 created/)
	assert.equal(couch.countWrites(), 2)

	const first = couch.doc(db, "task:2026-11-27_example-task")
	assert.equal(first?.title, "Example task")
	assert.equal(first?.status, "open")
	assert.deepEqual(first?.blockedBy, ["task:2026-11-26_predecessor"])
	assert.deepEqual(first?.verification, [
		{ check: "first check", status: "pending" },
		{ check: "second check", status: "passed" },
	])
	const second = couch.doc(db, "task:2026-11-27_second-task")
	assert.equal(second?.status, "ongoing")

	// 3. The second run finds the tasks it wrote before and leaves them alone.
	const writesBefore = couch.countWrites()
	const secondRun = await runMigrationScript(["--dir", tasksDir, "--apply"], {
		...process.env,
		RATTORNEY_COUCHDB_URL: couch.url,
		RATTORNEY_TASKS_DB: db,
	})
	assert.equal(secondRun.code, 0, secondRun.stderr)
	assert.match(secondRun.stdout, /0 created, 0 updated, 2 unchanged or kept/)
	assert.equal(couch.countWrites(), writesBefore)

	// The Markdown files stay where they are - the migration never deletes them.
	assert.equal(existsSync(join(tasksDir, "open", "2026-11-27_example-task.md")), true)
	assert.equal(existsSync(join(tasksDir, "ongoing", "2026-11-27_second-task.md")), true)
})
}

// --- export_verify_couchdb.test.ts ---
{
// The script is not part of the build: the test runs it from the source tree.
const SCRIPT = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "scripts",
  "export_verify_couchdb.mjs",
)

/**
 * The fixture of the canonical form.
 *
 * The same fixture and the same vectors are in the remote server's `tools/test-couchdb-backup.sh`:
 * the two implementations of the canonical form - this script and the remote server's
 * `tools/couchdb_logical_export.py` - have to agree on them, or the checksums of a migration
 * would mean two different things.
 */
const FIXTURE = {
  rows: [
    {
      id: "doc-b",
      key: "doc-b",
      value: { _id: "doc-b", _rev: "2-x", title: "Beta", body: "second body", count: 2 },
      doc: { _id: "doc-b", _rev: "2-x", title: "Beta", body: "second body", count: 2 },
    },
    {
      id: "doc-a",
      key: "doc-a",
      value: {
        _id: "doc-a",
        _rev: "1-y",
        title: "Alpha",
        body: "first body",
        nested: { b: 2, a: 1 },
        tags: ["x", "y"],
      },
      doc: {
        _id: "doc-a",
        _rev: "1-y",
        title: "Alpha",
        body: "first body",
        nested: { b: 2, a: 1 },
        tags: ["x", "y"],
      },
    },
    {
      id: "doc-ü",
      key: "doc-ü",
      value: { _id: "doc-ü", _rev: "1-z", body: "Unicode: äöü — ok" },
      doc: { _id: "doc-ü", _rev: "1-z", body: "Unicode: äöü — ok" },
    },
  ],
}

const EXPECTED = {
  count: 3,
  docs_sha256: "1f0ffef7a6289c8aab2757ebd2892daa78fe602a9c0bc029e248edcb8f296aea",
  body_sha256: "8b5027d77d81bf085ad219e8e7bb76c665721be17df572b9ab86c21440a1b7aa",
}

/** Run the script and return its standard output. */
function runScript(args: string[]): string {
  return execFileSync(process.execPath, [SCRIPT, ...args], { encoding: "utf8" })
}

test("the canonical form of a document set is the same on both sides of the migration", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-canonical-"))
  try {
    const fixture = join(tmp, "fixture.json")
    writeFileSync(fixture, JSON.stringify(FIXTURE))
    const result = parseMarkedJson(runScript(["checksum", "--file", fixture]))
    assert.deepEqual(result, EXPECTED)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})

test("fractional numbers canonicalise identically on both sides (RFC 8785 JCS)", () => {
  const tmp = mkdtempSync(join(tmpdir(), "rattorney-canonical-number-"))
  try {
    const fixture = join(tmp, "fixture.json")
    writeFileSync(
      fixture,
      JSON.stringify({
        rows: [
          {
            id: "doc-a",
            doc: {
              _id: "doc-a",
              _rev: "1-y",
              a: 0.1,
              b: 1.5,
              c: 0.00001,
              d: 1e-7,
              e: 1e21,
              f: -0.0,
              g: 5.0,
            },
          },
        ],
      }),
    )
    const result = parseMarkedJson(runScript(["checksum", "--file", fixture]))
    assert.deepEqual(result, {
      count: 1,
      docs_sha256: "b83157781ae61aed48fb11afa7851ad587f94631b7cc89d60b6b93725a6e7283",
      body_sha256: "01ba4719c80b6fe911b091a7c05124b64eeece964e09c058ef8f9805daca546b",
    })
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
})
}
