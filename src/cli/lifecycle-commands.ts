/**
 * The commands of the lifecycle of the tool (SRQ-RAT-170, SRQ-RAT-171, SRQ-RAT-172, SRQ-RAT-173).
 *
 * The four commands - the install, the update, the doctor and the uninstall - are the
 * composition of the commands that prepare and that examine the machine. Every one of them
 * takes `--json` and writes its answer on stdout, and every one of them refuses what it does
 * not understand on stderr.
 */
import { resolve } from "node:path"
import { readConnectionData, readMapExtension } from "@cmoniq/cmoniq-config"
import { formatDoctorConnectionLines, inspectDoctorConnections } from "@cmoniq/cmoniq-map"
import { runDoctor } from "../lifecycle/doctor.js"
import { runInit } from "../lifecycle/init.js"
import { maybeDispatchRattorneyUninstallPulse } from "../lifecycle/telemetry.js"
import { runUninstall } from "../lifecycle/uninstall.js"
import { runUpdate } from "../lifecycle/update.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { usageRefusal } from "../logging/refusal-message.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"

/** The usage of the four commands. */
const USAGE: Record<string, string> = {
  init: "rattorney init [--yes] [--json]",
  update: "rattorney update [--repo <dir>] [--json]",
  doctor: "rattorney doctor [--repo <dir>] [--json]",
  uninstall: "rattorney uninstall [--repo <dir>] [--purge] [--json]",
}

/** The repository the command acts on. */
function repoOf(flags: Record<string, string | boolean>): string {
  const flag = strFlag(flags, "repo")
  return flag === undefined ? process.cwd() : resolve(flag)
}

/** The install of rattorney on the machine. */
async function runInitCommand(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  json: boolean,
): Promise<number> {
  const result = await runInit({ env, yes: boolFlag(flags, "yes") })
  const payload = {
    command: "init",
    ok: result.ok,
    steps: result.steps.map((step) => ({ what: step.what, ok: step.ok, detail: step.detail })),
  }
  if (json) {
    printResult(JSON.stringify(payload, null, 2))
  } else {
    printResult(
      [
        boolFlag(flags, "yes")
          ? "The install of rattorney:"
          : "The install of rattorney would do the following (add --yes to let it):",
        ...result.steps.map((step) => `  ${step.what}: ${step.detail}`),
      ].join("\n"),
    )
  }
  return result.ok ? 0 : 1
}

/** The update of rattorney on the machine. */
function runUpdateCommand(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  json: boolean,
): number {
  const repo = strFlag(flags, "repo")
  const result = runUpdate({ env, repo: repo === undefined ? undefined : resolve(repo) })
  const payload = {
    command: "update",
    ok: result.ok,
    migrations: result.migrations.map((migration) => ({
      what: migration.what,
      legacy: migration.legacy,
      json: migration.json,
      outcome: migration.outcome,
      ...(migration.detail ? { detail: migration.detail } : {}),
    })),
    ideSlots: result.ideSlots,
    skills: result.skills,
  }
  if (json) {
    printResult(JSON.stringify(payload, null, 2))
  } else {
    printResult(
      [
        "The update of rattorney:",
        ...result.migrations.map((migration) => `  ${migration.outcome}: ${migration.legacy} -> ${migration.json}`),
        `  ide-slots: ${result.ideSlots}`,
        `  skills: ${result.skills}`,
      ].join("\n"),
    )
  }
  return result.ok ? 0 : 1
}

/** The doctor of rattorney. */
async function runDoctorCommand(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  json: boolean,
): Promise<number> {
  const result = await runDoctor({ env, repo: repoOf(flags) })
  const connections = inspectDoctorConnections(
    "rattorney",
    () => readConnectionData(env),
    () => readMapExtension(env),
  )
  const payload = {
    command: "doctor",
    ok: result.ok,
    telemetry: result.telemetry,
    checks: result.checks.map((check) => ({
      name: check.name,
      ok: check.ok,
      detail: check.detail,
      ...(check.remediation ? { remediation: check.remediation } : {}),
    })),
    connections,
  }
  if (json) {
    printResult(JSON.stringify(payload, null, 2))
  } else {
    printResult(
      [
        result.ok ? "The machine is ready for rattorney:" : "The machine is not ready for rattorney:",
        ...result.checks.map((check) =>
          check.ok
            ? `  [ok] ${check.name}: ${check.detail}`
            : `  [fail] ${check.name}: ${check.detail} - run: ${check.remediation ?? "rattorney init --yes"}`,
        ),
        `  telemetry: dailyPulse=${result.telemetry.dailyPulse}, checkIns=${result.telemetry.checkIns}`,
        ...formatDoctorConnectionLines(connections).map((line) => `  [map] ${line}`),
      ].join("\n"),
    )
  }
  return result.ok ? 0 : 1
}

/** The uninstall of rattorney from the machine. */
async function runUninstallCommand(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  json: boolean,
): Promise<number> {
  const purge = boolFlag(flags, "purge")
  await maybeDispatchRattorneyUninstallPulse({ env })
  const result = runUninstall({ env, repo: repoOf(flags), purge })
  const payload = {
    command: "uninstall",
    ok: result.ok,
    removed: result.removed,
    registryRemoved: result.registryRemoved,
    hooksRemoved: result.hooksRemoved,
    slotsRemoved: result.slotsRemoved,
    slotsPreservedFor: result.slotsPreservedFor,
    kept: result.kept,
    purged: result.purged,
  }
  if (json) {
    printResult(JSON.stringify(payload, null, 2))
  } else {
    const slotLine =
      result.slotsRemoved.length > 0
        ? [`  removed ide slots: ${result.slotsRemoved.join(", ")}`]
        : result.slotsPreservedFor.length > 0
          ? [`  preserved ide slots for: ${result.slotsPreservedFor.join(", ")}`]
          : []
    printResult(
      [
        "The uninstall of rattorney:",
        ...result.removed.map((file) => `  removed: ${file}`),
        ...result.hooksRemoved.map((hook) => `  removed: ${hook}`),
        ...slotLine,
        ...result.purged.map((file) => `  purged: ${file}`),
        ...result.kept.map((file) => `  kept: ${file}`),
      ].join("\n"),
    )
  }
  return result.ok ? 0 : 1
}

/**
 * Run one of the four commands of the lifecycle of the tool.
 *
 * The command refuses a positional argument it does not take, and it answers with the exit
 * code of the machine: zero when every step or every check succeeded, one otherwise.
 */
export async function runLifecycleCommand(
  command: string,
  rest: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<number> {
  const { flags, positional } = parseArgs(rest)
  const json = boolFlag(flags, "json")
  if (positional.length > 0) {
    reportRefusal(usageRefusal(command, USAGE[command]), CLI_REFUSED)
    return 2
  }
  if (command === "init") return await runInitCommand(flags, env, json)
  if (command === "update") return runUpdateCommand(flags, env, json)
  if (command === "doctor") return await runDoctorCommand(flags, env, json)
  return await runUninstallCommand(flags, env, json)
}
