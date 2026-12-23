/**
 * The doctor of rattorney (SRQ-RAT-172).
 *
 * The doctor is the composition of the checks that tell whether the machine is ready: the
 * configuration of the user, the store, the charter of the user, the skills of rattorney, the
 * entry of rattorney in the registry of the tools of the machine, and the commit-msg hook while
 * the `commitGate` feature is on.
 *
 * Every check names the command that repairs it, so that a reader of the answer knows what to
 * run without asking.
 */
import { existsSync } from "node:fs"
import { cmoniqToolsPath, readCmoniqToolsRegistry, readJsonConfig } from "@cmoniq/cmoniq-config"
import { charterPath, configPath, defaultSqlitePath, loadConfig } from "../charter/config.js"
import { isCommitFormatEnabled } from "../hooks/commit-msg.js"
import { validateCharter } from "../charter/manager.js"
import { causeOf } from "../logging/output.js"
import { createStoreFromConfig } from "../store/factory.js"
import { RATTORNEY_TOOL } from "../skills/registry-entry.js"
import { commitMsgHookState } from "./hooks.js"
import { checkSkills } from "./skills.js"
import { readRattorneyTelemetryStatus, type RattorneyTelemetryDoctorStatus } from "./telemetry.js"

/** One check of the doctor and what it found. */
export interface DoctorCheck {
  /** The name of the check. */
  readonly name: string
  /** Whether the check passed. */
  readonly ok: boolean
  /** What the check found, in words. */
  readonly detail: string
  /** The command that repairs the check, when the check failed. */
  readonly remediation?: string
}

/** The result of the doctor. */
export interface DoctorResult {
  /** Whether every check passed. */
  readonly ok: boolean
  /** The checks of the doctor, in the order they ran. */
  readonly checks: readonly DoctorCheck[]
  /** Current opt-in telemetry and local check-in flags (SRQ-RAT-191). */
  readonly telemetry: RattorneyTelemetryDoctorStatus
}

/** What the doctor needs to know about the machine. */
export interface DoctorOptions {
  /** The environment of the machine. */
  readonly env?: NodeJS.ProcessEnv
  /** The repository the hooks of rattorney belong to. */
  readonly repo?: string
}

/** The command that installs rattorney on the machine. */
const INIT_COMMAND = "rattorney init --yes"

/** The check of the configuration of the user. */
function checkConfig(env: NodeJS.ProcessEnv): DoctorCheck {
  const file = configPath(env)
  if (!existsSync(file)) {
    return {
      name: "config",
      ok: false,
      detail: `the configuration of the user is missing at ${file}`,
      remediation: INIT_COMMAND,
    }
  }
  try {
    loadConfig(env)
    return { name: "config", ok: true, detail: `the configuration of the user is at ${file}` }
  } catch (error) {
    return {
      name: "config",
      ok: false,
      detail: `the configuration of the user does not load: ${causeOf(error).message}`,
      remediation: INIT_COMMAND,
    }
  }
}

/** The check of the store of the machine. */
async function checkStore(env: NodeJS.ProcessEnv): Promise<DoctorCheck> {
  try {
    const cfg = loadConfig(env)
    const store = { ...cfg.store, local_path: cfg.store.local_path ?? defaultSqlitePath(env) }
    const health = await createStoreFromConfig({ ...cfg, store }).health()
    if (!health.ok) {
      return {
        name: "store",
        ok: false,
        detail: `the store of the machine does not answer: ${health.detail ?? health.backend}`,
        remediation: "rattorney store init",
      }
    }
    return { name: "store", ok: true, detail: `the store of the machine answers (${health.backend})` }
  } catch (error) {
    return {
      name: "store",
      ok: false,
      detail: `the store of the machine refused: ${causeOf(error).message}`,
      remediation: "rattorney store init",
    }
  }
}

/** The check of the charter of the user. */
function checkCharter(env: NodeJS.ProcessEnv): DoctorCheck {
  const file = charterPath(env)
  if (!existsSync(file)) {
    return {
      name: "charter",
      ok: false,
      detail: `the charter of the user is missing at ${file}`,
      remediation: "rattorney charter init",
    }
  }
  const res = validateCharter(readJsonConfig(file))
  if (res.errors.length > 0) {
    return {
      name: "charter",
      ok: false,
      detail: `the charter of the user does not validate: ${res.errors.join("; ")}`,
      remediation: "rattorney charter init --force",
    }
  }
  return { name: "charter", ok: true, detail: `the charter of the user is at ${file}` }
}

/** The check of the skills of rattorney. */
function checkInstalledSkills(env: NodeJS.ProcessEnv): DoctorCheck {
  try {
    const report = checkSkills(env)
    if (report.upToDate) {
      return { name: "skills", ok: true, detail: "the skills of rattorney are in step with the deck" }
    }
    const drift = [
      ...report.missing.map((file) => `missing ${file}`),
      ...report.outdated.map((file) => `outdated ${file}`),
      ...report.stale.map((file) => `stale ${file}`),
    ]
    return {
      name: "skills",
      ok: false,
      detail: drift.length > 0 ? drift.join(", ") : "the skills of rattorney are not in step with the deck",
      remediation: INIT_COMMAND,
    }
  } catch (error) {
    return {
      name: "skills",
      ok: false,
      detail: `the check of the skills refused: ${causeOf(error).message}`,
      remediation: INIT_COMMAND,
    }
  }
}

/** The check of the entry of rattorney in the registry of the tools of the machine. */
function checkRegistry(env: NodeJS.ProcessEnv): DoctorCheck {
  const file = cmoniqToolsPath(env)
  try {
    const registry = readCmoniqToolsRegistry(file)
    if (registry.tools[RATTORNEY_TOOL] === undefined) {
      return {
        name: "registry",
        ok: false,
        detail: `rattorney is not installed - it is not recorded in ${file}`,
        remediation: INIT_COMMAND,
      }
    }
    return { name: "registry", ok: true, detail: `rattorney is recorded in ${file}` }
  } catch (error) {
    return {
      name: "registry",
      ok: false,
      detail: `the registry of the tools refused: ${causeOf(error).message}`,
      remediation: INIT_COMMAND,
    }
  }
}

/** The check of the commit-msg hook of the repository. */
function checkCommitMsgHook(repo: string): DoctorCheck {
  const state = commitMsgHookState(repo)
  if (state.installed) {
    return { name: "commit-msg-hook", ok: true, detail: state.detail }
  }
  return {
    name: "commit-msg-hook",
    ok: false,
    detail: state.detail,
    remediation: "rattorney hook install --commit-msg",
  }
}

/**
 * Examine the machine and tell whether rattorney is ready.
 *
 * The check of the commit-msg hook runs where the commit format of the repository is on: the
 * commit-msg hook is the hook of that gate, and that gate cannot be on while the commit gate is
 * off. A machine that gates its commits but does not ask for the format has nothing to repair.
 */
export async function runDoctor(options: DoctorOptions = {}): Promise<DoctorResult> {
  const env = options.env ?? process.env
  const repo = options.repo ?? process.cwd()
  const checks: DoctorCheck[] = []
  checks.push(checkConfig(env))
  checks.push(await checkStore(env))
  checks.push(checkCharter(env))
  checks.push(checkInstalledSkills(env))
  checks.push(checkRegistry(env))
  if (isCommitFormatEnabled(repo, env)) {
    checks.push(checkCommitMsgHook(repo))
  }
  return { ok: checks.every((check) => check.ok), checks, telemetry: readRattorneyTelemetryStatus(env) }
}
