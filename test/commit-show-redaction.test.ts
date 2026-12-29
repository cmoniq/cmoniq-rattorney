import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"
import { REDACTED } from "@cmoniq/cmoniq-logging"
import {
  gitBuildApprovedTree,
  gitCommitApprove,
  gitCommitShow,
  gitDir,
  MemoryStore,
  RequestContractEngine,
  runPreCommitHook,
} from "../src/index.js"
import { redactUnifiedDiff } from "../src/hooks/redact-diff.js"
import { git, initScratchRepo } from "./cli-helpers.js"

/**
 * Display-only masking of secret-shaped values in `rattorney commit show` (`t-708a1e`).
 *
 * Synthetic secret fixtures are assembled at runtime via helper builders so the tracked test
 * source contains no literal credential-shaped strings (`check_public_leak_scan.mjs`).
 */

const kv = (name: string, value: string): string => [name, value].join("=")
const addedLine = (content: string): string => ["+", content].join("")
const removedLine = (content: string): string => ["-", content].join("")
const bearerHeader = (value: string): string => ["Authorization", ": ", "Bearer ", value].join("")
const basicDbUrl = (value: string): string => ["https://admin", `${value}@db.internal:5984/app`].join(":")
const pemEdge = (edge: "BEGIN" | "END", label = ""): string => ["-----", edge, " ", label, "PRIVATE KEY-----"].join("")

const FAKE_OPENAI_KEY = ["sk", "proj1234567890abcdefghijklmnop"].join("-")
const FAKE_AWS_KEY = ["AKIA", "IOSFODNN7EXAMPLE"].join("")
const FAKE_GH_TOKEN = ["ghp", "1234567890abcdefghijklmnopqrstuv"].join("_")
const FAKE_ASSIGNED_API_KEY = "custom_api_key_value_987654321"
const FAKE_ASSIGNED_TOKEN = "assigned_token_value_987654321"
const FAKE_BEARER_TOKEN = "bearer_secret_token_9876543210"
const FAKE_JWT = [
  "eyJhbGciOiJIUzI1NiJ9",
  "eyJzdWIiOiJ0ZXN0LXVzZXIifQ",
  "SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
].join(".")
const FAKE_PASSWORD = "SuperSecretPassword_987654"
const FAKE_URL_PASSWORD = "DbUrlSecretPass_456789"
const FAKE_PEM_BODY_1 = "MIIEpAIBAAKCAQEA7VJTUt9us8cKjMzEfYyjiWA4R4M2bS1fWIcPm1"
const FAKE_PEM_BODY_2 = "abc123def456ghi789jkl012mno345pqr678stu901vwx234yz5678"
const RSA_PEM_BEGIN = pemEdge("BEGIN", "RSA ")
const RSA_PEM_END = pemEdge("END", "RSA ")
const GENERIC_PEM_BEGIN = pemEdge("BEGIN")
const GENERIC_PEM_END = pemEdge("END")

const SECRET_FIXTURE_CONTENT = [
  kv("api_key", FAKE_ASSIGNED_API_KEY),
  `const openai = "${FAKE_OPENAI_KEY}"`,
  `const aws = "${FAKE_AWS_KEY}"`,
  kv("token", FAKE_ASSIGNED_TOKEN),
  `const github = "${FAKE_GH_TOKEN}"`,
  bearerHeader(FAKE_BEARER_TOKEN),
  `const jwt = "${FAKE_JWT}"`,
  kv("password", FAKE_PASSWORD),
  `const dbUrl = "${basicDbUrl(FAKE_URL_PASSWORD)}"`,
  RSA_PEM_BEGIN,
  FAKE_PEM_BODY_1,
  FAKE_PEM_BODY_2,
  RSA_PEM_END,
  "",
].join("\n")

const NORMAL_CODE_CONTENT = [
  'import { redactText } from "@cmoniq/cmoniq-logging"',
  "export const RELEASE_DATE = '2026-12-29'",
  "2026-12-29",
  "100000000",
  "export const tokenCount = 42",
  'export const passwordResetUrl = "/reset"',
  'export const secretPath = "~/.config/app/config.json"',
  "export function add(a: number, b: number): number {",
  "  return a + b",
  "}",
  "",
].join("\n")

const ALL_RAW_SECRETS = [
  FAKE_ASSIGNED_API_KEY,
  FAKE_OPENAI_KEY,
  FAKE_AWS_KEY,
  FAKE_ASSIGNED_TOKEN,
  FAKE_GH_TOKEN,
  FAKE_BEARER_TOKEN,
  FAKE_JWT,
  FAKE_PASSWORD,
  FAKE_URL_PASSWORD,
  FAKE_PEM_BODY_1,
  FAKE_PEM_BODY_2,
  RSA_PEM_BEGIN,
  RSA_PEM_END,
] as const

test("gitCommitShow masks secret-shaped values in staged diffs while keeping normal code diffs intact", (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  writeFileSync(join(repo, "secrets.env"), SECRET_FIXTURE_CONTENT, "utf8")
  writeFileSync(join(repo, "normal.ts"), NORMAL_CODE_CONTENT, "utf8")
  git(repo, ["add", "secrets.env", "normal.ts"])

  const shown = gitCommitShow(repo, [])

  for (const secret of ALL_RAW_SECRETS) {
    assert.equal(shown.includes(secret), false, `staged diff leaked raw credential (${secret})`)
  }

  assert.match(shown, /=== WARNING: secret-shaped values masked ===/)
  assert.match(shown, /display-only/i)
  assert.ok(shown.includes(addedLine(kv("api_key", REDACTED))), "api_key assignment should keep key name and diff prefix")
  assert.ok(shown.includes(addedLine(`const openai = "${REDACTED}"`)), "known API key should be masked in place")
  assert.ok(shown.includes(addedLine(kv("token", REDACTED))), "token assignment should keep key name and diff prefix")
  assert.ok(shown.includes(addedLine(bearerHeader(REDACTED))), "Authorization header should mask token value")
  assert.ok(shown.includes(addedLine(kv("password", REDACTED))), "password assignment should keep key name and diff prefix")
  assert.ok(
    shown.includes(addedLine(`const dbUrl = "${basicDbUrl(REDACTED)}"`)),
    "URL password should keep user and host intact",
  )
  assert.ok(shown.includes(addedLine(REDACTED)), "PEM private key block should be masked with diff prefix preserved")

  // Normal code lines, including bare ISO dates and numbers prefixed with `+` in unified diff, stay intact.
  assert.ok(shown.includes(addedLine('import { redactText } from "@cmoniq/cmoniq-logging"')))
  assert.ok(shown.includes(addedLine("2026-12-29")), "diff `+` prefix must not falsely trigger phone redaction on dates")
  assert.ok(shown.includes(addedLine("100000000")), "diff `+` prefix must not falsely trigger phone redaction on numbers")
  assert.ok(shown.includes(addedLine("export const tokenCount = 42")))
  assert.ok(shown.includes(addedLine('export const passwordResetUrl = "/reset"')))
  assert.ok(shown.includes(addedLine('export const secretPath = "~/.config/app/config.json"')))
  assert.ok(shown.includes(addedLine("  return a + b")))
})

test("gitCommitShow masks secret-shaped values in HEAD diffs (including CLI output) and isolates unclosed PEM hunks", (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const oldPassword = "OldSecretValue_11111"
  writeFileSync(join(repo, "app.ts"), "export const version = 1\n", "utf8")
  writeFileSync(join(repo, "key.pem"), "placeholder\n", "utf8")
  writeFileSync(join(repo, "config.txt"), `${kv("password", oldPassword)}\n`, "utf8")
  git(repo, ["add", "app.ts", "key.pem", "config.txt"])
  git(repo, ["commit", "-m", "initial fixture"])

  // Modify tracked files in working tree without staging them (HEAD diff path).
  writeFileSync(join(repo, "config.txt"), SECRET_FIXTURE_CONTENT, "utf8")
  // Truncated/unclosed PEM header without an END footer must not swallow the next file's diff.
  writeFileSync(join(repo, "key.pem"), `${GENERIC_PEM_BEGIN}\n${FAKE_PEM_BODY_1}\n`, "utf8")
  writeFileSync(join(repo, "app.ts"), `export const version = 2\n${NORMAL_CODE_CONTENT}`, "utf8")

  const shown = gitCommitShow(repo, ["config.txt", "key.pem", "app.ts"], { requestId: "req-mask-head" })

  for (const secret of [...ALL_RAW_SECRETS, oldPassword]) {
    assert.equal(shown.includes(secret), false, `HEAD diff leaked raw credential (${secret})`)
  }

  assert.match(shown, /=== the request ===\n  req-mask-head/)
  assert.match(shown, /=== WARNING: secret-shaped values masked ===/)
  assert.ok(shown.includes(removedLine(kv("password", REDACTED))), "removed secret lines must also be masked")
  assert.ok(shown.includes(addedLine(kv("password", REDACTED))), "added secret lines must be masked")
  assert.ok(shown.includes("diff --git a/app.ts b/app.ts"), "subsequent file diff must survive an unclosed PEM hunk")
  assert.ok(shown.includes(addedLine("export const version = 2")))
  assert.ok(shown.includes(addedLine("export const tokenCount = 42")))

  // Verify the compiled CLI `rattorney commit show` prints the same masked diff.
  const cli = join(import.meta.dirname, "..", "src", "cli", "main.js")
  const cliOut = execFileSync(
    process.execPath,
    [cli, "commit", "show", "--repo", repo, "--request", "req-mask-head", "--", "config.txt", "key.pem", "app.ts"],
    { encoding: "utf8" },
  )
  for (const secret of [...ALL_RAW_SECRETS, oldPassword]) {
    assert.equal(cliOut.includes(secret), false, `CLI commit show leaked raw credential (${secret})`)
  }
  assert.match(cliOut, /=== WARNING: secret-shaped values masked ===/)
  assert.ok(cliOut.includes(addedLine("export const version = 2")))
})

test("gitCommitShow leaves clean normal code diffs intact without a false redaction warning", (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const cleanFile = [
    NORMAL_CODE_CONTENT,
    `export const EXPECTED_MARKER = "${REDACTED}"`,
    `export const note = "${kv("password", REDACTED)}"`,
    "",
  ].join("\n")
  writeFileSync(join(repo, "clean.ts"), cleanFile, "utf8")
  git(repo, ["add", "clean.ts"])

  const stagedShown = gitCommitShow(repo, [])
  const headShown = gitCommitShow(repo, ["clean.ts"])

  for (const shown of [stagedShown, headShown]) {
    assert.doesNotMatch(shown, /WARNING: secret-shaped values masked/)
    assert.ok(shown.includes(addedLine("2026-12-29")))
    assert.ok(shown.includes(addedLine("export const tokenCount = 42")))
    assert.ok(shown.includes(addedLine(`export const EXPECTED_MARKER = "${REDACTED}"`)))
  }
})

test("gitCommitApprove binds the exact unmasked Git tree hash and does not mutate working tree or index files", async (t) => {
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))

  const secretPath = join(repo, "secrets.env")
  writeFileSync(secretPath, SECRET_FIXTURE_CONTENT, "utf8")
  git(repo, ["add", "secrets.env"])

  const rawBytesBefore = readFileSync(secretPath, "utf8")
  const rawBlobBefore = git(repo, ["rev-parse", ":secrets.env"]).trim()
  const expectedUnmaskedTree = git(repo, ["write-tree"]).trim()

  // Display-only masking via both staged and HEAD modes.
  const shownStaged = gitCommitShow(repo, [])
  const shownHead = gitCommitShow(repo, ["secrets.env"])
  assert.equal(shownStaged.includes(FAKE_PASSWORD), false)
  assert.equal(shownHead.includes(FAKE_OPENAI_KEY), false)

  // Working tree and Git index remain byte-for-byte identical after gitCommitShow.
  assert.equal(readFileSync(secretPath, "utf8"), rawBytesBefore)
  assert.equal(git(repo, ["rev-parse", ":secrets.env"]).trim(), rawBlobBefore)
  assert.equal(git(repo, ["write-tree"]).trim(), expectedUnmaskedTree)

  // gitCommitApprove binds the exact unmasked tree hash (both explicit paths and whole index).
  const store = new MemoryStore()
  const approvedByPath = await gitCommitApprove(store, repo, ["secrets.env"])
  assert.equal(approvedByPath.tree, expectedUnmaskedTree)
  assert.equal(gitBuildApprovedTree(repo, ["secrets.env"]), expectedUnmaskedTree)

  const approval = await store.getApprovalToken(gitDir(repo))
  assert.ok(approval)
  assert.equal(approval.tree, expectedUnmaskedTree)

  // A real pre-commit check accepts the unmasked staged tree using the bound approval.
  const engine = new RequestContractEngine(store)
  const preCommit = await runPreCommitHook(store, engine, repo, { RATTORNEY_SESSION_ID: "ses_mask_test" })
  assert.equal(preCommit.exitCode, 0, preCommit.stderr)

  // Whole-index approval also binds the exact unmasked tree without mutating disk or index.
  const approvedAll = await gitCommitApprove(store, repo, [])
  assert.equal(approvedAll.tree, expectedUnmaskedTree)
  assert.equal(readFileSync(secretPath, "utf8"), rawBytesBefore)
  assert.equal(git(repo, ["rev-parse", ":secrets.env"]).trim(), rawBlobBefore)
  assert.equal(git(repo, ["write-tree"]).trim(), expectedUnmaskedTree)
})

test("gitCommitShow masks secrets in unborn repositories and when rotating lines inside a PEM block", (t) => {
  // Unborn repo (no HEAD commit yet): falls back from `diff HEAD` to `diff --cached`.
  const unborn = mkdtempSync(join(tmpdir(), "rattorney-unborn-mask-"))
  t.after(() => rmSync(unborn, { recursive: true, force: true }))
  git(unborn, ["init", "-q"])
  writeFileSync(join(unborn, "init.env"), `${kv("token", FAKE_ASSIGNED_TOKEN)}\n`, "utf8")
  git(unborn, ["add", "init.env"])

  const unbornShown = gitCommitShow(unborn, ["init.env"])
  assert.equal(unbornShown.includes(FAKE_ASSIGNED_TOKEN), false)
  assert.ok(unbornShown.includes(addedLine(kv("token", REDACTED))))
  assert.match(unbornShown, /=== WARNING: secret-shaped values masked ===/)

  // Rotating a key line inside an existing PEM block masks both old and new body lines.
  const repo = initScratchRepo()
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  writeFileSync(
    join(repo, "service.pem"),
    [GENERIC_PEM_BEGIN, FAKE_PEM_BODY_1, GENERIC_PEM_END, "export const ok = true", ""].join("\n"),
    "utf8",
  )
  git(repo, ["add", "service.pem"])
  git(repo, ["commit", "-m", "seed pem"])

  writeFileSync(
    join(repo, "service.pem"),
    [GENERIC_PEM_BEGIN, FAKE_PEM_BODY_2, GENERIC_PEM_END, "export const ok = true", ""].join("\n"),
    "utf8",
  )

  const rotatedShown = gitCommitShow(repo, ["service.pem"])
  assert.equal(rotatedShown.includes(FAKE_PEM_BODY_1), false, "old PEM body line leaked")
  assert.equal(rotatedShown.includes(FAKE_PEM_BODY_2), false, "new PEM body line leaked")
  assert.ok(rotatedShown.includes(REDACTED))
  assert.ok(rotatedShown.includes(" export const ok = true"), "trailing context line after PEM block must keep prefix")
})

test("redactUnifiedDiff masks secrets in hunk header context while keeping range headers intact", () => {
  const hunkAssign = (val: string): string => ["const ", "password", ' = "', val, '"'].join("")
  const raw = [
    "diff --git a/cfg.ts b/cfg.ts",
    "index 1111111..2222222 100644",
    "--- a/cfg.ts",
    "+++ b/cfg.ts",
    `@@ -10,4 +10,5 @@ ${hunkAssign(FAKE_PASSWORD)}`,
    " export const keep = true",
    addedLine(`export const other = "${FAKE_OPENAI_KEY}"`),
  ].join("\n")

  const result = redactUnifiedDiff(raw)
  assert.equal(result.maskedCount, 2)
  assert.equal(result.diff.includes(FAKE_PASSWORD), false)
  assert.equal(result.diff.includes(FAKE_OPENAI_KEY), false)
  assert.ok(result.diff.includes(`@@ -10,4 +10,5 @@ ${hunkAssign(REDACTED)}`))
  assert.ok(result.diff.includes(addedLine(`export const other = "${REDACTED}"`)))
})
