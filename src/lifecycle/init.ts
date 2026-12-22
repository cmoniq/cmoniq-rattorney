/**
 * The install of rattorney on the machine (SRQ-RAT-170).
 *
 * The install is the composition of the commands that prepare the machine: the configuration of
 * the user, the store, the charter of the user, the skills of rattorney through rizzler and the
 * entry of rattorney in the registry of the tools of the machine. Every step keeps what is
 * already in place, so a second install writes nothing.
 *
 * Without the confirmation `--yes` the command changes nothing: it names what it would change.
 */
import { existsSync } from "node:fs"
import { cmoniqToolsPath, readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import { detectInstalledIdes, installIdePlugin } from "@cmoniq/cmoniq-ide-adapter"
import { charterPath, configPath, defaultSqlitePath, loadConfig, saveConfig } from "../charter/config.js"
import { initCharter } from "../charter/manager.js"
import { causeOf } from "../logging/output.js"
import { createStoreFromConfig } from "../store/factory.js"
import type { Store } from "../store/types.js"
import { RATTORNEY_TOOL, registerRattorney } from "../skills/registry-entry.js"
import { installSkills } from "./skills.js"

/** One step of the install and what it did. */
export interface InitStep {
  /** The name of the step. */
  readonly what: string
  /** Whether the step succeeded. */
  readonly ok: boolean
  /** What the step did, in words. */
  readonly detail: string
}

/** The result of the install of rattorney. */
export interface InitResult {
  /** Whether every step succeeded. */
  readonly ok: boolean
  /** The steps of the install, in the order they ran. */
  readonly steps: readonly InitStep[]
}

/** What the install needs to know about the machine. */
export interface InitOptions {
  /** The environment of the machine. */
  readonly env?: NodeJS.ProcessEnv
  /** Whether the command may change the machine. */
  readonly yes?: boolean
}

/**
 * The store of the machine, as the configuration of the user names it.
 *
 * The path of the local store is resolved with the environment of the caller, so that a store
 * of a machine without a state of its own lands in the home of that machine.
 */
function storeOf(env: NodeJS.ProcessEnv): Store {
  const cfg = loadConfig(env)
  const store = { ...cfg.store, local_path: cfg.store.local_path ?? defaultSqlitePath(env) }
  return createStoreFromConfig({ ...cfg, store })
}

/** Write the configuration of the user, when the machine has none. */
function initConfig(env: NodeJS.ProcessEnv, yes: boolean): InitStep {
  const file = configPath(env)
  if (existsSync(file)) {
    return { what: "config", ok: true, detail: `the configuration of the user is at ${file}` }
  }
  if (!yes) {
    return { what: "config", ok: true, detail: `the configuration of the user would be written to ${file}` }
  }
  saveConfig(loadConfig(env), env)
  return { what: "config", ok: true, detail: `the configuration of the user was written to ${file}` }
}

/** Prepare the store of the machine. */
async function initStore(env: NodeJS.ProcessEnv, yes: boolean): Promise<InitStep> {
  const cfg = loadConfig(env)
  const localPath = cfg.store.backend === "local" ? (cfg.store.local_path ?? defaultSqlitePath(env)) : undefined
  if (!yes) {
    return {
      what: "store",
      ok: true,
      detail:
        localPath === undefined
          ? `the store of the machine is the ${cfg.store.backend} store of the configuration`
          : `the store of the machine would be prepared at ${localPath}`,
    }
  }
  try {
    const store = storeOf(env)
    await store.init()
    return { what: "store", ok: true, detail: "the store of the machine is ready" }
  } catch (error) {
    return { what: "store", ok: false, detail: `the store of the machine refused: ${causeOf(error).message}` }
  }
}

/** Write the charter of the user, when the machine has none. */
function initCharterFile(env: NodeJS.ProcessEnv, yes: boolean): InitStep {
  const file = charterPath(env)
  if (existsSync(file)) {
    return { what: "charter", ok: true, detail: `the charter of the user is at ${file}` }
  }
  if (!yes) {
    return { what: "charter", ok: true, detail: `the charter of the user would be written to ${file}` }
  }
  try {
    const charter = initCharter(env, false)
    return { what: "charter", ok: true, detail: `the charter of the user was written to ${charter.path}` }
  } catch (error) {
    return { what: "charter", ok: false, detail: `the charter of the user refused: ${causeOf(error).message}` }
  }
}

/**
 * Install the skills of rattorney through rizzler.
 */
function initSkills(env: NodeJS.ProcessEnv, yes: boolean): InitStep {
  try {
    const report = installSkills(env, !yes)
    const verb = yes ? "are installed" : "would be installed"
    return {
      what: "skills",
      ok: true,
      detail: `the skills of rattorney ${verb} through rizzler (${report.written.length} file(s))`,
    }
  } catch (error) {
    return { what: "skills", ok: false, detail: `the delivery of the skills refused: ${causeOf(error).message}` }
  }
}

/**
 * Record rattorney in the registry of the tools of the machine.
 *
 * The entry is written before the delivery of the skills: the registry is an input of the
 * compilation, and an entry that appears with the delivery would move the hash of the inputs on
 * the next run.
 */
function initRegistry(env: NodeJS.ProcessEnv, yes: boolean): InitStep {
  const file = cmoniqToolsPath(env)
  try {
    const registry = readCmoniqToolsRegistry(file)
    const entry = registry.tools[RATTORNEY_TOOL]
    const named =
      entry !== undefined &&
      entry.package !== undefined &&
      entry.rizzdeck !== undefined &&
      entry.configFiles !== undefined &&
      Array.isArray(entry.ideHooks) &&
      entry.ideHooks.length > 0
    if (named && !yes) {
      return { what: "registry", ok: true, detail: `rattorney is recorded in ${file}` }
    }
    if (!yes) {
      return { what: "registry", ok: true, detail: `rattorney would be recorded in ${file}` }
    }
    registerRattorney(env, file)
    return { what: "registry", ok: true, detail: `rattorney is recorded in ${file}` }
  } catch (error) {
    return { what: "registry", ok: false, detail: `the registry of the tools refused: ${causeOf(error).message}` }
  }
}

/** Install the shared IDE plugin slot for every detected agentic IDE on the machine. */
function initIdeSlots(env: NodeJS.ProcessEnv, yes: boolean): InitStep {
  try {
    const ides = detectInstalledIdes(env)
    if (ides.length === 0) {
      return { what: "ide-slots", ok: true, detail: "no agentic IDE was detected on the machine" }
    }
    if (!yes) {
      return { what: "ide-slots", ok: true, detail: `the IDE plugin slots would be installed for ${ides.join(", ")}` }
    }
    const installed = installIdePlugin({ env, ides })
    if (installed.failures.length > 0) {
      return { what: "ide-slots", ok: false, detail: `IDE slot registration failed: ${installed.failures.join("; ")}` }
    }
    return { what: "ide-slots", ok: true, detail: `the IDE plugin slots are installed for ${ides.join(", ")}` }
  } catch (error) {
    return { what: "ide-slots", ok: false, detail: `the IDE plugin slot install refused: ${causeOf(error).message}` }
  }
}

/**
 * Install rattorney on the machine.
 *
 * Runs config, store, charter, registry, IDE plugin slots, and rizzler skills in dependency order.
 */
export async function runInit(options: InitOptions = {}): Promise<InitResult> {
  const env = options.env ?? process.env
  const yes = options.yes === true
  const steps: InitStep[] = []
  steps.push(initConfig(env, yes))
  steps.push(await initStore(env, yes))
  steps.push(initCharterFile(env, yes))
  steps.push(initRegistry(env, yes))
  steps.push(initIdeSlots(env, yes))
  steps.push(initSkills(env, yes))
  return { ok: steps.every((step) => step.ok), steps }
}
