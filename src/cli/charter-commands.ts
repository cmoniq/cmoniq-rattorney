import { existsSync } from "node:fs"
import { readJsonConfig } from "@cmoniq/cmoniq-config"
import {
  auditCharter,
  charterPath,
  initCharter,
  loadCharter,
  renderCharter,
  validateCharter,
} from "../charter/manager.js"
import type { ClauseSection } from "../charter/types.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage, usageRefusal } from "../logging/refusal-message.js"
import { parseArgs, strFlag } from "./args.js"

/** Run the `rattorney charter` command group (does not require the store). */
export function runCharterCommand(
  sub: string | undefined,
  rest: string[],
  env: NodeJS.ProcessEnv = process.env,
): number {
  const { flags } = parseArgs(rest)
  if (sub === undefined) {
    reportRefusal(usageRefusal("charter", "rattorney charter <init|validate|show|render|audit> [options]"), CLI_REFUSED)
    return 2
  }
  if (sub === "init") {
    const res = initCharter(env, Boolean(flags.force))
    printResult(res.created ? `Created charter at ${res.path}` : `Charter already exists at ${res.path}`)
    return 0
  }
  if (sub === "validate") {
    const file = charterPath(env)
    if (!existsSync(file)) {
      printResult(`No user charter at ${file} (using shipped default "Simon's charter").`)
      return 0
    }
    const res = validateCharter(readJsonConfig(file))
    if (res.errors.length > 0) {
      reportRefusal(
        refusalMessage({
          verdict: "REFUSED: the charter of this repository does not validate.",
          cause: `The charter reports:\n- ${res.errors.join("\n- ")}`,
        }),
        CLI_REFUSED,
      )
      return 1
    }
    printResult(`Charter valid: ${file}`)
    return 0
  }
  const charter = loadCharter(env)
  if (sub === "show") {
    printResult(JSON.stringify(charter, null, 2))
    return 0
  }
  if (sub === "render") {
    const section = strFlag(flags, "section") as ClauseSection | undefined
    printResult(renderCharter(charter, { short: Boolean(flags.short), section }))
    return 0
  }
  if (sub === "audit") {
    const findings = auditCharter(charter)
    if (findings.length === 0) {
      printResult("Charter audit clean: all enabled clauses have valid enforcers.")
      return 0
    }
    for (const f of findings) printResult(`[${f.kind}] ${f.message}`)
    return findings.some((f) => f.kind === "unknown-enforcer") ? 1 : 0
  }
  return 2
}
