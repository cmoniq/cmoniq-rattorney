/**
 * The `rattorney skills` command group (SRQ-RAT-155, SRQ-RAT-156).
 *
 * `sync` writes the skills compiled from the rizzdeck into the skill folders of the IDEs when
 * rattorney governs its own skills, `check` tells whether those folders match the configuration,
 * and `render` prints the compiled skills without writing them.
 */
import { AGENTIC_IDES, type AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import { SKILLS_NOTED, SKILLS_REFUSED, SKILLS_WARNED } from "../logging/events.js"
import { printResult, reportRefusal, reportWarning } from "../logging/output.js"
import { refusalMessage, usageRefusal, warningMessage } from "../logging/refusal-message.js"
import { getLogger } from "../logging/logger.js"
import { recordRattorneyDeck } from "../skills/registry-entry.js"
import {
  checkRattorneySkills,
  followConfigChange,
  renderRattorneySkills,
  SkillGovernanceError,
  syncRattorneySkills,
} from "../skills/sync.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"
import { splitJsonFlag } from "./json-flag.js"

const USAGE = "rattorney skills <sync|check|render> [options]"

/** What `--ide` names: every installed IDE, no IDE at all, or the named ones. */
type IdeChoice = { readonly ides?: readonly AgenticIde[] } | { readonly error: string }

/** Parse `--ide auto|none|<ide>[,<ide>]`. */
export function parseIdeChoice(raw: string | undefined): IdeChoice {
  const value = raw?.trim()
  if (!value || value === "auto") return {}
  if (value === "none") return { ides: [] }
  const ides: AgenticIde[] = []
  for (const part of value.split(",").map((name) => name.trim()).filter(Boolean)) {
    if (!(AGENTIC_IDES as readonly string[]).includes(part)) {
      return { error: `unknown IDE "${part}". The IDEs are: ${AGENTIC_IDES.join(", ")}, auto, none.` }
    }
    if (!ides.includes(part as AgenticIde)) ides.push(part as AgenticIde)
  }
  return { ides }
}

function refuse(verdict: string, cause: string, wayOut?: string): number {
  reportRefusal(refusalMessage({ verdict, cause, ...(wayOut ? { wayOut } : {}) }), SKILLS_REFUSED)
  return 1
}

function causeOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

function runSync(flags: Record<string, string | boolean>, json: boolean, env: NodeJS.ProcessEnv): number {
  const choice = parseIdeChoice(strFlag(flags, "ide"))
  if ("error" in choice) return refuse("REFUSED: the IDE selection was rejected.", choice.error, `  rattorney skills sync --ide auto|none|${AGENTIC_IDES.join("|")}`)
  try {
    const report = syncRattorneySkills({ env, ...choice, dryRun: boolFlag(flags, "dry-run") })
    if (json) {
      printResult(JSON.stringify(report, null, 2))
      return 0
    }
    const lines = [report.dryRun ? "DRY RUN: nothing is written." : `The skills of rattorney are in step (registry: ${report.registryPath}).`]
    if (report.ides.length === 0) lines.push("No IDE was selected or found: no skill folder was touched.")
    for (const ide of report.ides) {
      lines.push(`  ${ide.ide} (${ide.skillsDir}): ${ide.written.length} written, ${ide.unchanged.length} unchanged, ${ide.removed.length} removed`)
    }
    printResult(lines.join("\n"))
    return 0
  } catch (err) {
    if (err instanceof SkillGovernanceError) {
      return refuse(
        "REFUSED: rattorney does not write its skills on this machine.",
        `${err.message}. rizzstructions delivers them, so rattorney leaves the skill folders of the IDEs alone.`,
        '  Let rattorney deliver its own skills: set tools.rattorney.governedBy to "self" in the registry, then run rattorney skills sync.\n' +
          "  Read the skills of this configuration without writing them: rattorney skills render",
      )
    }
    return refuse("REFUSED: the skills of rattorney could not be written.", causeOf(err))
  }
}

function runCheck(flags: Record<string, string | boolean>, json: boolean, env: NodeJS.ProcessEnv): number {
  recordRattorneyDeck(env)
  const choice = parseIdeChoice(strFlag(flags, "ide"))
  if ("error" in choice) return refuse("REFUSED: the IDE selection was rejected.", choice.error, `  rattorney skills check --ide auto|none|${AGENTIC_IDES.join("|")}`)
  try {
    const report = checkRattorneySkills({ env, ...choice })
    if (json) {
      printResult(JSON.stringify(report, null, 2))
      return report.upToDate ? 0 : 1
    }
    if (!report.checked) {
      printResult(`The skills of rattorney are governed by ${report.governance.governedBy}: rattorney holds no skill to check.`)
      return 0
    }
    if (report.upToDate) {
      printResult(`The skills of rattorney match the configuration (${report.ides.join(", ") || "no IDE"}).`)
      return 0
    }
    const lines = ["The skills of rattorney do not match the configuration:"]
    for (const path of report.missing) lines.push(`  missing:  ${path}`)
    for (const path of report.outdated) lines.push(`  outdated: ${path}`)
    for (const path of report.stale) lines.push(`  stale:    ${path}`)
    lines.push("Write them again with: rattorney skills sync")
    printResult(lines.join("\n"))
    return 1
  } catch (err) {
    return refuse("REFUSED: the skills of rattorney could not be checked.", causeOf(err))
  }
}

function runRender(flags: Record<string, string | boolean>, json: boolean, env: NodeJS.ProcessEnv): number {
  recordRattorneyDeck(env)
  const raw = strFlag(flags, "ide")
  let ide: AgenticIde | undefined
  if (raw !== undefined) {
    if (!(AGENTIC_IDES as readonly string[]).includes(raw)) {
      return refuse("REFUSED: the IDE was rejected.", `unknown IDE "${raw}". The IDEs are: ${AGENTIC_IDES.join(", ")}.`)
    }
    ide = raw as AgenticIde
  }
  const only = strFlag(flags, "skill")
  try {
    const skills = renderRattorneySkills({ env, ...(ide ? { ide } : {}) }).filter((skill) => only === undefined || skill.skillId === only)
    if (only !== undefined && skills.length === 0) {
      return refuse(`REFUSED: the skill "${only}" is not part of this configuration.`, "A skill of a feature that is off is not compiled.", "  rattorney skills render")
    }
    if (json) {
      printResult(JSON.stringify(skills, null, 2))
      return 0
    }
    printResult(skills.map((skill) => `<!-- ${skill.path} -->\n${skill.content}`).join("\n"))
    return 0
  } catch (err) {
    return refuse("REFUSED: the skills of rattorney could not be compiled.", causeOf(err))
  }
}

/** Run one subcommand of `rattorney skills`. */
export function runSkillsCommand(sub: string | undefined, rest: string[], env: NodeJS.ProcessEnv = process.env): number {
  const { json, argv } = splitJsonFlag(rest)
  const { flags } = parseArgs(argv)
  if (sub === "sync") return runSync(flags, json, env)
  if (sub === "check") return runCheck(flags, json, env)
  if (sub === "render") return runRender(flags, json, env)
  reportRefusal(usageRefusal("skills", USAGE), SKILLS_REFUSED)
  return 2
}

/**
 * Keep the skills in step after a change of the configuration.
 *
 * The change of the configuration stands either way: a delivery that fails is a warning, not a
 * refusal of the change. The deck and the config file are recorded before the governance is
 * read: they belong to the entry of the tool and not to a delivery of it.
 */
export function followConfigChangeWithSkills(env: NodeJS.ProcessEnv = process.env): void {
  recordRattorneyDeck(env)
  const outcome = followConfigChange({ env })
  if (outcome.kind === "failed") {
    reportWarning(
      warningMessage("the skills of rattorney did not follow the configuration", `${outcome.error}\nWrite them again with: rattorney skills sync`),
      SKILLS_WARNED,
    )
    return
  }
  if (outcome.kind === "synced") {
    const changed = outcome.report.ides.reduce((sum, ide) => sum + ide.written.length + ide.removed.length, 0)
    getLogger().info(`the skills of rattorney follow the configuration: ${changed} file(s) changed`, { event: SKILLS_NOTED })
  }
}
