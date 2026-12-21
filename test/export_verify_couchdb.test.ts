import test from "node:test"
import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { parseMarkedJson } from "./work-cli-helpers.js"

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
 * The same fixture and the same vectors are in the board's `tools/test-couchdb-backup.sh`:
 * the two implementations of the canonical form - this script and the board's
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
