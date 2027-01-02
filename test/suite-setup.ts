/**
 * The setup of the test run.
 *
 * The archive of a test run needs nothing here: cmon-logging recognises the test files among
 * the parent processes and writes below the temp folder by itself.
 */

import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { AGENT_MARK_VARIABLES, AGENT_SESSION_VARIABLES, EXPLICIT_IDE_VARIABLES } from "@cmoniq/cmoniq-ide-adapter"

// The commit gate reads "agent or owner" from these variables. A test run inherits them from the
// session that starts it, so a test that needs an agent session passes its own env - and the run
// itself carries none of them.
for (const name of [...AGENT_SESSION_VARIABLES, ...AGENT_MARK_VARIABLES, ...EXPLICIT_IDE_VARIABLES]) delete process.env[name]

// Many test files share one Node process under `--test-isolation=none` and register
// exit cleanup hooks (temp templates, loggers, proxy sockets); lift the default 10-listener cap.
process.setMaxListeners(0)

// Single per-process temp root cleaned up on exit so test runs never leak orphaned /tmp dirs.
const suiteRoot = mkdtempSync(join(tmpdir(), "rattorney-suite-"))
const suiteConfigDir = join(suiteRoot, "config")
const suiteXdgConfigDir = join(suiteRoot, "xdg-config")
const suiteStateHome = join(suiteRoot, "state")
const suiteToolsDir = join(suiteRoot, "tools")
for (const dir of [suiteConfigDir, suiteXdgConfigDir, suiteStateHome, suiteToolsDir]) {
  mkdirSync(dir, { recursive: true })
}
process.on("exit", () => {
  rmSync(suiteRoot, { recursive: true, force: true })
})

// The configuration of the user belongs to the person who runs the tests, not to the tests: a
// test run reads the configuration of an empty directory, so it never reads the real one and
// never writes it. A test that needs a configuration of its own names its own directory.
process.env.RATTORNEY_CONFIG_DIR = suiteConfigDir
process.env.XDG_CONFIG_HOME = suiteXdgConfigDir

// The state of rattorney - its database, work-focus state, and requirement search proofs - belongs
// to the person who runs the tests as well: a test run starts with an empty isolated XDG state
// directory so tests opt into abilities.json explicitly instead of leaking host or global focus
// state into unrelated hook tests. Clear RIZZSTRUCTIONS_STATE_DIR and RIZZSTRUCTIONS_SERVICE_URL
// as well because contract-publisher and task-focus-publish check RIZZSTRUCTIONS_STATE_DIR before
// XDG_STATE_HOME and would otherwise publish to the host's live rizzstructions service.
process.env.XDG_STATE_HOME = suiteStateHome
delete process.env.CMONIQ_WORK_FOCUS_STATE_DIR

/** Ambient host service variables cleared before every rattorney test process runs. */
export const MACHINE_SERVICE_ENV = [
  "RIZZSTRUCTIONS_STATE_DIR",
  "RIZZSTRUCTIONS_SERVICE_URL",
  "QUOTAPUS_REMOTE_URL",
  "QUOTAPUS_API_TOKEN",
  "RATTORNEY_STORE",
  "RATTORNEY_STORE_BACKEND",
  "RATTORNEY_STORE_TIMEOUT_MS",
  "RATTORNEY_REMOTE_URL",
  "RATTORNEY_API_TOKEN",
  "RATTORNEY_WORK_TOKEN",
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
] as const

// The registry of the tools of the machine decides who writes the skills of rattorney, and a
// change of the configuration reads it. A test run reads a registry of its own, so it never
// writes a skill into an IDE of the person who runs the tests.
process.env.CMONIQ_TOOLS_FILE = join(suiteToolsDir, "cmoniq-tools.json")

// The marking and claim/close of a batch task ask quotapus for served models and limits.
// The quotapus of the machine belongs to the person who runs the tests: a test run asks an
// address where nothing listens and clears ambient remote/auth env vars so quotapus does not
// answer. A test that needs an answer of quotapus passes its own URL, token, or fetch.
process.env.RATTORNEY_QUOTAPUS_URL = "http://127.0.0.1:9"

// The store and sibling services of the machine belong to the person who runs the tests as well:
// a workstation that is wired to the remote server or a live rizzstructions/quotapus service would
// otherwise answer from host state. Clear every ambient service/store variable so the suite
// reads its own isolated SQLite database and never publishes to host services.
for (const name of MACHINE_SERVICE_ENV) {
  delete process.env[name]
}
