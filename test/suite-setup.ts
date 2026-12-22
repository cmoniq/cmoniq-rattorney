/**
 * The setup of the test run.
 *
 * The archive of a test run needs nothing here: cmon-logging recognises the test files among
 * the parent processes and writes below the temp folder by itself.
 */

import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGENT_MARK_VARIABLES, AGENT_SESSION_VARIABLES } from "@cmoniq/cmoniq-ide-adapter"

// The commit gate reads "agent or owner" from these variables. A test run inherits them from the
// session that starts it, so a test that needs an agent session passes its own env - and the run
// itself carries none of them.
for (const name of [...AGENT_SESSION_VARIABLES, ...AGENT_MARK_VARIABLES]) delete process.env[name]

// The configuration of the user belongs to the person who runs the tests, not to the tests: a
// test run reads the configuration of an empty directory, so it never reads the real one and
// never writes it. A test that needs a configuration of its own names its own directory.
process.env.RATTORNEY_CONFIG_DIR = mkdtempSync(join(tmpdir(), "rattorney-suite-config-"))

// The state of rattorney - its database and the proofs of a requirement search - belongs to the
// person who runs the tests as well: a test run keeps its state in a folder of its own, so it
// never writes into the state folder of the machine.
const suiteStateHome = mkdtempSync(join(tmpdir(), "rattorney-suite-state-"))
process.env.XDG_STATE_HOME = suiteStateHome

// Seed an isolated ability catalog (with focus profiles) inside the suite state directory so
// tests creating batch/audit-plans tasks can resolve focus profiles without touching host state.
const suiteFocusDir = join(suiteStateHome, "cmoniq", "work-focus")
mkdirSync(suiteFocusDir, { recursive: true })
writeFileSync(
  join(suiteFocusDir, "abilities.json"),
  `${JSON.stringify(
    {
      abilities: [
        "domain:general-development",
        "domain:testing-and-reliability",
        "skill:explore-and-archive",
        "skill:implement-features",
        "skill:repro-first-bugfix",
        "skill:test-design-and-boundaries",
        "skill:req-house-style",
        "skill:req-authoring-and-audit",
        "reminder:simplicity-first",
        "reminder:delete-superseded-code",
      ],
      focusProfiles: {
        explore: ["skill:explore-and-archive"],
        "batch-implement": [
          "domain:general-development",
          "domain:testing-and-reliability",
          "skill:implement-features",
          "reminder:simplicity-first",
          "reminder:delete-superseded-code",
        ],
        "batch-bugfix": [
          "domain:general-development",
          "domain:testing-and-reliability",
          "skill:repro-first-bugfix",
          "reminder:simplicity-first",
        ],
        "verify-and-test": [
          "domain:testing-and-reliability",
          "skill:test-design-and-boundaries",
        ],
        "audit-srq": ["skill:req-house-style", "skill:req-authoring-and-audit"],
      },
    },
    null,
    2,
  )}\n`,
  "utf8",
)

// The registry of the tools of the machine decides who writes the skills of rattorney, and a
// change of the configuration reads it. A test run reads a registry of its own, so it never
// writes a skill into an IDE of the person who runs the tests.
process.env.CMONIQ_TOOLS_FILE = join(mkdtempSync(join(tmpdir(), "rattorney-suite-tools-")), "cmoniq-tools.json")

// The marking of a batch task asks quotapus which models it serves. The quotapus of the machine
// belongs to the person who runs the tests: a test run asks an address where nothing listens, so
// quotapus does not answer and the models of the registry of the test decide. A test that needs
// an answer of quotapus passes a fetch of its own.
process.env.RATTORNEY_QUOTAPUS_URL = "http://127.0.0.1:9"

// The store of the machine belongs to the person who runs the tests as well: a workstation that
// is wired to the board would otherwise run the suite against the records of the board, and a
// suite that answers from the board proves nothing about the machine it claims to describe.
// The variables that name the store go away, so the suite reads the embedded SQLite database of
// the state folder of the run. A test that needs another backend names it for itself.
for (const name of [
  "RATTORNEY_STORE",
  "RATTORNEY_STORE_BACKEND",
  "RATTORNEY_STORE_TIMEOUT_MS",
  "RATTORNEY_REMOTE_URL",
  "RATTORNEY_API_TOKEN",
  "RATTORNEY_COUCHDB_URL",
  "RATTORNEY_COUCHDB_USER",
  "RATTORNEY_COUCHDB_PASSWORD",
  "RATTORNEY_REQUESTS_DB",
  "RATTORNEY_APPROVALS_DB",
  "RATTORNEY_TASKS_DB",
  "RATTORNEY_INCIDENTS_DB",
  "RATTORNEY_MEMORIES_DB",
  "RATTORNEY_SQLITE_PATH",
  "RATTORNEY_OFFLINE_CACHE",
  "RATTORNEY_CACHE_DIR",
]) {
  delete process.env[name]
}
