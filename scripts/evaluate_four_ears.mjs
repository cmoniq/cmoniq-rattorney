#!/usr/bin/env node
/**
 * Repeatable four-ears semantic quality and anti-duplication evaluator.
 *
 * Reads recorded messages from the configured Rattorney store, scores every reading with
 * deterministic cross-ear overlap and hygiene checks, and optionally invokes an LLM-as-a-judge
 * rubric over a stratified sample.
 */
import { execFileSync } from "node:child_process"
import { readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { connectTo } from "@cmoniq/cmoniq-logging"
import {
  buildJudgePrompt,
  compareQualityReports,
  createStoreFromConfig,
  evaluateReadingDeterministic,
  formatQualityReportText,
  loadConfig,
  parseJudgeResponse,
  summarizeQualityReport,
} from "../dist/src/index.js"

const DEFAULT_LIMIT = 200
const DEFAULT_SAMPLE = 10
const DEFAULT_CLAUDE_MODEL = "haiku"
const JUDGE_TIMEOUT_MS = 60_000

const USAGE = `Usage: node scripts/evaluate_four_ears.mjs [options]

Options:
  --since <YYYY-MM-DD>      Only include messages received on or after this ISO date prefix
  --ide <name>              Filter by agentic IDE (antigravity, claude-code, codex, opencode, none)
  --session <id>            Filter to one session id
  --exclude-session <id>    Exclude one session id (repeatable)
  --include-program         Include origin="program" prompts (excluded by default)
  --limit <n>               Max recent readings with requests to evaluate (default: ${DEFAULT_LIMIT})
  --judge <claude|opencode|cmd>
                            Run 5-dimension LLM-as-a-judge rubric over a stratified sample
  --judge-model <model>     Model passed to claude/opencode judge (default for claude: ${DEFAULT_CLAUDE_MODEL})
  --judge-cmd <command>     Custom shell command for --judge cmd (reads prompt on stdin, outputs JSON)
  --sample <n>              Number of readings to send to the LLM judge (default: ${DEFAULT_SAMPLE})
  --output <file.json>      Write full JSON report to file (for later --compare)
  --compare <baseline.json> Compare current report against a previously saved JSON report
  --json                    Print JSON report to stdout instead of human-readable text
  --help, -h                Show this help text
`

function failUsage(message) {
  process.stderr.write(`ERROR: ${message}\n\n${USAGE}`)
  process.exit(2)
}

function parseCliArgs(argv) {
  const opts = {
    since: undefined,
    ide: undefined,
    session: undefined,
    excludeSessions: new Set(),
    includeProgram: false,
    limit: DEFAULT_LIMIT,
    judge: undefined,
    judgeModel: undefined,
    judgeCmd: undefined,
    sample: DEFAULT_SAMPLE,
    output: undefined,
    compare: undefined,
    asJson: false,
  }

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = () => {
      if (i + 1 >= argv.length) failUsage(`Missing value for ${arg}`)
      i += 1
      return argv[i]
    }
    switch (arg) {
      case "--help":
      case "-h":
        process.stdout.write(USAGE)
        process.exit(0)
      case "--since":
        opts.since = next()
        break
      case "--ide":
        opts.ide = next()
        break
      case "--session":
        opts.session = next()
        break
      case "--exclude-session":
        opts.excludeSessions.add(next())
        break
      case "--include-program":
        opts.includeProgram = true
        break
      case "--limit": {
        const n = Number(next())
        if (!Number.isInteger(n) || n <= 0) failUsage("--limit must be a positive integer")
        opts.limit = n
        break
      }
      case "--judge": {
        const mode = next()
        if (mode !== "claude" && mode !== "opencode" && mode !== "cmd") {
          failUsage(`Unsupported --judge "${mode}" (expected claude, opencode, or cmd)`)
        }
        opts.judge = mode
        break
      }
      case "--judge-model":
        opts.judgeModel = next()
        break
      case "--judge-cmd":
        opts.judgeCmd = next()
        break
      case "--sample": {
        const n = Number(next())
        if (!Number.isInteger(n) || n <= 0) failUsage("--sample must be a positive integer")
        opts.sample = n
        break
      }
      case "--output":
        opts.output = next()
        break
      case "--compare":
        opts.compare = next()
        break
      case "--json":
        opts.asJson = true
        break
      default:
        failUsage(`Unknown option "${arg}"`)
    }
  }
  if (opts.judge === "cmd" && !opts.judgeCmd) {
    failUsage("--judge cmd requires --judge-cmd <command>")
  }
  return opts
}

function runJudge(mode, prompt, model, cmd) {
  if (mode === "claude") {
    const chosenModel = model || DEFAULT_CLAUDE_MODEL
    return execFileSync(
      "claude",
      [
        "-p",
        "--model",
        chosenModel,
        "--no-session-persistence",
        "--settings",
        '{"disableAllHooks":true}',
        "--tools",
        "",
        "--output-format",
        "text",
      ],
      {
        cwd: tmpdir(),
        input: prompt,
        encoding: "utf8",
        timeout: JUDGE_TIMEOUT_MS,
        maxBuffer: 2 * 1024 * 1024,
      },
    )
  }
  if (mode === "opencode") {
    const args = ["run", "--archived"]
    if (model) args.push("--model", model)
    args.push(prompt)
    return execFileSync("opencode", args, {
      encoding: "utf8",
      timeout: JUDGE_TIMEOUT_MS,
      maxBuffer: 2 * 1024 * 1024,
    })
  }
  connectTo("agents", "cli")
  return execFileSync("bash", ["-lc", cmd], {
    input: prompt,
    encoding: "utf8",
    timeout: JUDGE_TIMEOUT_MS,
    maxBuffer: 2 * 1024 * 1024,
  })
}

/** Pick a round-robin sample across IDEs (most recent first within each IDE). */
function pickStratifiedSample(records, count) {
  const byIde = new Map()
  for (const record of [...records].reverse()) {
    const ide = record.ide ?? "none"
    if (!byIde.has(ide)) byIde.set(ide, [])
    byIde.get(ide).push(record)
  }
  const queues = [...byIde.values()]
  const selected = []
  while (selected.length < count && queues.some((q) => q.length > 0)) {
    for (const q of queues) {
      if (selected.length >= count) break
      if (q.length > 0) selected.push(q.shift())
    }
  }
  return selected
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const store = createStoreFromConfig(loadConfig())
  const all = await store.listAllMessages()

  const filtered = all
    .filter((m) => (m.requests?.length ?? 0) > 0)
    .filter((m) => opts.includeProgram || m.origin !== "program")
    .filter((m) => !opts.since || String(m.received ?? "").startsWith(opts.since) || String(m.received ?? "") >= opts.since)
    .filter((m) => !opts.ide || (m.ide ?? "none") === opts.ide)
    .filter((m) => !opts.session || m.session === opts.session)
    .filter((m) => !opts.excludeSessions.has(m.session))
    .sort((a, b) => String(a.received).localeCompare(String(b.received)))
    .slice(-opts.limit)

  const recordById = new Map(filtered.map((m) => [m.id, m]))
  const judgedIds = opts.judge
    ? new Set(pickStratifiedSample(filtered, opts.sample).map((m) => m.id))
    : new Set()

  const judgeErrors = []
  const entries = filtered.map((record) => {
    const base = evaluateReadingDeterministic(record)
    if (!judgedIds.has(record.id)) return base
    try {
      const raw = runJudge(opts.judge, buildJudgePrompt(recordById.get(record.id)), opts.judgeModel, opts.judgeCmd)
      const parsed = parseJudgeResponse(raw)
      if (!parsed.ok) {
        judgeErrors.push({ id: record.id, error: parsed.error })
        return base
      }
      return { ...base, judge: parsed.score }
    } catch (err) {
      judgeErrors.push({ id: record.id, error: err instanceof Error ? err.message : String(err) })
      return base
    }
  })

  const report = summarizeQualityReport(entries)
  let comparison
  if (opts.compare) {
    const baseline = JSON.parse(readFileSync(opts.compare, "utf8"))
    comparison = compareQualityReports(baseline, report)
  }

  if (opts.output) {
    writeFileSync(opts.output, JSON.stringify(report, null, 2) + "\n", "utf8")
  }

  if (opts.asJson) {
    process.stdout.write(JSON.stringify({ report, ...(comparison ? { comparison } : {}), judgeErrors }, null, 2) + "\n")
  } else {
    process.stdout.write(formatQualityReportText(report, comparison) + "\n")
    if (judgeErrors.length > 0) {
      process.stderr.write(`WARN: ${judgeErrors.length} judge call(s) failed: ${judgeErrors.map((e) => `${e.id}: ${e.error}`).join("; ")}\n`)
    }
  }
}

await main()
