/**
 * The delivery of the skills of rattorney through the rizzler (SRQ-RAT-156).
 *
 * rizzler owns the delivery: it knows the IDEs of the machine, it compiles the rizzdeck of
 * rattorney against the context of rattorney, it writes the skill files into the IDEs that
 * rizzstructions does not serve, it takes them away from the IDEs that rizzstructions serves, and
 * it keeps the record of the files it wrote.
 *
 * rattorney keeps what only it knows: the features of its charter, the shape of its store and the
 * governance of its own skills.
 */
import { existsSync } from "node:fs"
import { dirname } from "node:path"
import {
  cmoniqToolsPath,
  readCmoniqToolsRegistry,
  upsertCmoniqToolEntry,
  type CmoniqToolEntry,
  type CmoniqToolsRegistry,
} from "@cmoniq/cmoniq-config"
import { AGENTIC_IDES, detectEnabledIdes, skillAreaDir, type AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import {
  checkToolSkills,
  compileStandaloneSkills,
  governorOf,
  installToolSkills,
  pushRizzplaysOfTool,
  type PushRizzplayOptions,
  namedGovernor,
  syncToolSkills,
  type Rizzdeck,
  type RizzdeckSkillFile,
  type ToolInstallReport,
  type ToolSyncReport,
} from "@cmoniq/cmoniq-rizzler"
import { loadConfig, loadFeatures } from "../charter/config.js"
import type { AttorneyConfig } from "../charter/types.js"
import type { FeaturesConfig } from "../charter/features.js"
import {
  loadRattorneyRizzdeck,
  rattorneyRizzdeckContext,
  rattorneyRizzdeckDir,
  rattorneySkillConfig,
} from "./deck.js"
import { RATTORNEY_TOOL, rattorneyConfigFiles } from "./registry-entry.js"

export { RATTORNEY_TOOL } from "./registry-entry.js"

/** Who writes the native skills of rattorney. */
export type SkillGovernor = "self" | "rizzstructions"

/** The governance of the skills, and whether the registry names it or it was derived. */
export interface SkillGovernance {
  readonly governedBy: SkillGovernor
  /** The registry names the governor itself; a derived governor was never chosen. */
  readonly recorded: boolean
}

/**
 * The governance of the skills of rattorney on this machine.
 *
 * A registry that names no governor leaves the skills to rizzstructions when rizzstructions is
 * registered - it delivers them through its playbook - and to rattorney itself otherwise.
 */
export function skillGovernance(registry: CmoniqToolsRegistry): SkillGovernance {
  const entry = registry.tools[RATTORNEY_TOOL]
  const named = namedGovernor(entry)
  if (named !== undefined) return { governedBy: named, recorded: true }
  return { governedBy: governorOf(entry ?? {}, registry), recorded: false }
}

/** Everything a delivery of the skills reads: the machine, the configuration and the deck. */
export interface SkillDeliveryOptions {
  readonly env?: NodeJS.ProcessEnv
  /** The IDEs to deliver to; without them the IDEs installed on the machine. */
  readonly ides?: readonly AgenticIde[]
  readonly registryPath?: string
  readonly deck?: Rizzdeck
  readonly deckDir?: string
  readonly config?: AttorneyConfig
  readonly features?: FeaturesConfig
}

/** The resolved inputs of a delivery. */
interface DeliveryInputs {
  readonly env: NodeJS.ProcessEnv
  readonly registryPath: string
  readonly registry: CmoniqToolsRegistry
  readonly deck: Rizzdeck
  readonly deckDir: string
  readonly config: AttorneyConfig
  readonly features: FeaturesConfig
}

function resolveInputs(options: SkillDeliveryOptions): DeliveryInputs {
  const env = options.env ?? process.env
  const registryPath = options.registryPath ?? cmoniqToolsPath(env)
  const deckDir = options.deckDir ?? rattorneyRizzdeckDir()
  return {
    env,
    registryPath,
    registry: readCmoniqToolsRegistry(registryPath),
    deck: options.deck ?? loadRattorneyRizzdeck(deckDir),
    deckDir,
    config: options.config ?? loadConfig(env),
    features: options.features ?? loadFeatures(env),
  }
}

/**
 * The tools of the machine as a self-governed delivery sees them.
 *
 * The delivery writes `governedBy: "self"` into the registry, so the skills it writes already
 * say that rattorney keeps them in step.
 */
function selfGovernedTools(registry: CmoniqToolsRegistry): Record<string, unknown> {
  const entry = registry.tools[RATTORNEY_TOOL] ?? {}
  return { ...registry.tools, [RATTORNEY_TOOL]: { ...entry, governedBy: "self" } }
}

/** The config the rizzdeck of rattorney is compiled against. */
function skillConfigOf(inputs: DeliveryInputs): Record<string, unknown> {
  return rattorneySkillConfig({ config: inputs.config, features: inputs.features })
}

/** Compile the skills of rattorney for one IDE. */
export function compileRattorneySkills(
  deck: Rizzdeck,
  input: {
    readonly config: AttorneyConfig
    readonly features: FeaturesConfig
    readonly tools: Readonly<Record<string, unknown>>
    /** The environment of the machine; the wiring of the IDE is read from it. */
    readonly env?: NodeJS.ProcessEnv
  },
  ide?: AgenticIde,
): RizzdeckSkillFile[] {
  return compileStandaloneSkills(deck, rattorneyRizzdeckContext({ ...input, ...(ide ? { ide } : {}) }))
}

/** Refresh only the governed prompts, using the same feature state as native skills. */
export function pushRattorneyRizzplay(options: PushRizzplayOptions = {}) {
  const inputs = resolveInputs({ env: options.env })
  const dryRun = options.dryRun ?? false
  const report = pushRizzplaysOfTool(
    RATTORNEY_TOOL, inputs.deck, inputs.deckDir, rattorneyConfigFiles(inputs.env).filter(existsSync),
    inputs.registry, inputs.env, dryRun, skillConfigOf(inputs),
  )
  return { ...report, tool: RATTORNEY_TOOL, dryRun }
}

/** The IDEs whose skill folder holds a path. */
function ideOfPath(path: string, env: NodeJS.ProcessEnv): AgenticIde | undefined {
  return AGENTIC_IDES.find((ide) => dirname(dirname(path)) === skillAreaDir(ide, env))
}

/** The IDEs a recorded delivery wrote to. */
export function recordedIdes(entry: CmoniqToolEntry | undefined, env: NodeJS.ProcessEnv = process.env): AgenticIde[] {
  const ides = new Set<AgenticIde>()
  for (const path of entry?.nativeSkills ?? []) {
    const ide = ideOfPath(path, env)
    if (ide !== undefined) ides.add(ide)
  }
  return AGENTIC_IDES.filter((ide) => ides.has(ide))
}

/** The result of a delivery for one IDE. */
export interface IdeSkillReport {
  readonly ide: AgenticIde
  readonly skillsDir: string
  readonly written: readonly string[]
  readonly unchanged: readonly string[]
  readonly removed: readonly string[]
}

/** The result of a delivery of the skills. */
export interface SkillSyncReport {
  readonly governedBy: SkillGovernor
  readonly dryRun: boolean
  readonly registryPath: string
  readonly ides: readonly IdeSkillReport[]
}

/** A delivery that the governance of the machine does not allow. */
export class SkillGovernanceError extends Error {
  constructor(readonly governance: SkillGovernance, readonly registryPath: string) {
    super(
      `the skills of rattorney are governed by rizzstructions in ${registryPath}` +
        (governance.recorded ? "" : " (rizzstructions is registered and the registry names no governor)"),
    )
    this.name = "SkillGovernanceError"
  }
}

/** The IDEs a delivery works on. */
function idesOf(options: SkillDeliveryOptions, inputs: DeliveryInputs): AgenticIde[] {
  if (options.ides !== undefined) return [...options.ides]
  return detectEnabledIdes(inputs.env, RATTORNEY_TOOL)
}

/** The report of rizzler in the shape of rattorney. */
function skillReportOf(
  report: ToolInstallReport | ToolSyncReport,
  registryPath: string,
  dryRun: boolean,
  governedBy: SkillGovernor,
): SkillSyncReport {
  return {
    governedBy,
    dryRun,
    registryPath,
    ides: report.ides.map((ide) => ({
      ide: ide.ide,
      skillsDir: ide.skillsDir,
      written: ide.written,
      unchanged: ide.unchanged,
      removed: ide.removed,
    })),
  }
}

/**
 * Compile the rizzdeck and write the skills of rattorney into the skill folders of the IDEs.
 *
 * rizzler writes the skills: it compiles the rizzdeck of rattorney against the context of
 * rattorney, writes the skill files into the IDEs that rizzstructions does not serve, takes the
 * skills of a feature that is now off away, and records the deck, the config file and the exact
 * paths of the skills in the registry. The registry names `governedBy: "self"`, because that is
 * the decision of rattorney itself. A dry run writes and removes nothing.
 */
export function syncRattorneySkills(options: SkillDeliveryOptions & { readonly dryRun?: boolean } = {}): SkillSyncReport {
  const inputs = resolveInputs(options)
  const governance = skillGovernance(inputs.registry)
  if (governance.governedBy !== "self") throw new SkillGovernanceError(governance, inputs.registryPath)

  const dryRun = options.dryRun === true
  const ides = idesOf(options, inputs)
  if (!dryRun) {
    // The governor of the skills of rattorney is the decision of rattorney itself, so the
    // registry names it before rizzler writes the record of the delivery.
    upsertCmoniqToolEntry(inputs.registryPath, RATTORNEY_TOOL, {
      ...(inputs.registry.tools[RATTORNEY_TOOL] ?? {}),
      governedBy: "self",
    })
  }
  const report = installToolSkills({
    tool: RATTORNEY_TOOL,
    deck: inputs.deck,
    deckFolder: inputs.deckDir,
    configFiles: rattorneyConfigFiles(inputs.env),
    ides,
    env: inputs.env,
    tools: selfGovernedTools(inputs.registry),
    config: skillConfigOf(inputs),
    dryRun,
  })
  return skillReportOf(report, inputs.registryPath, dryRun, "self")
}

/**
 * Fill the skills of rattorney (SRQ-RZL-004).
 *
 * Every command of rattorney fills the skills of the tool: rizzler writes the skill files into the
 * IDEs that rizzstructions does not serve, takes them away from the IDEs that rizzstructions
 * serves, and writes the rizzplay of the tool into the store when the deck or the configuration
 * changed since the last write.
 *
 * A machine whose registry names no governor gets no skill folder written behind its back:
 * rattorney never registers itself, and the developer chooses the standalone delivery with
 * `rattorney skills sync`.
 */
export function fillRattorneySkills(options: SkillDeliveryOptions = {}): SkillSyncReport {
  const inputs = resolveInputs(options)
  const governance = skillGovernance(inputs.registry)
  if (!governance.recorded) {
    return { governedBy: governance.governedBy, dryRun: false, registryPath: inputs.registryPath, ides: [] }
  }
  const report = syncToolSkills({
    tool: RATTORNEY_TOOL,
    deck: inputs.deck,
    deckFolder: inputs.deckDir,
    configFiles: rattorneyConfigFiles(inputs.env),
    ides: options.ides ?? detectEnabledIdes(inputs.env, RATTORNEY_TOOL),
    env: inputs.env,
    tools: selfGovernedTools(inputs.registry),
    config: skillConfigOf(inputs),
  })
  return skillReportOf(report, inputs.registryPath, false, governance.governedBy)
}

/** What the skill folders hold against what the configuration compiles to. */
export interface SkillCheckReport {
  readonly governance: SkillGovernance
  readonly registryPath: string
  /** Whether the check compared anything: only a self-governed machine has skills of rattorney. */
  readonly checked: boolean
  readonly upToDate: boolean
  readonly ides: readonly AgenticIde[]
  readonly missing: readonly string[]
  readonly outdated: readonly string[]
  readonly stale: readonly string[]
}

/**
 * Check the delivered skills against the configuration.
 *
 * A skill is missing when the configuration compiles it and the folder does not hold it,
 * outdated when the folder holds another text, and stale when rattorney recorded it and the
 * configuration no longer compiles it. A machine whose skills rizzstructions governs is not
 * checked: rattorney holds no skill there.
 */
export function checkRattorneySkills(options: SkillDeliveryOptions = {}): SkillCheckReport {
  const inputs = resolveInputs(options)
  const governance = skillGovernance(inputs.registry)
  const entry = inputs.registry.tools[RATTORNEY_TOOL]
  if (governance.governedBy !== "self") {
    return { governance, registryPath: inputs.registryPath, checked: false, upToDate: true, ides: [], missing: [], outdated: [], stale: [] }
  }
  const recorded = recordedIdes(entry, inputs.env)
  const report = checkToolSkills({
    tool: RATTORNEY_TOOL,
    deck: inputs.deck,
    deckFolder: inputs.deckDir,
    configFiles: rattorneyConfigFiles(inputs.env),
    ides: recorded.length > 0 ? recorded : detectEnabledIdes(inputs.env, RATTORNEY_TOOL),
    env: inputs.env,
    tools: selfGovernedTools(inputs.registry),
    config: skillConfigOf(inputs),
  })
  return {
    governance,
    registryPath: inputs.registryPath,
    checked: true,
    upToDate: report.upToDate,
    ides: report.ides.map((ide) => ide.ide),
    missing: report.missing,
    outdated: report.outdated,
    stale: report.stale,
  }
}

/**
 * Compile the skills of rattorney without writing them.
 *
 * The render is the same text a delivery writes, for any governance: rizzstructions and the
 * developer read with it what the skills of this configuration say.
 */
export function renderRattorneySkills(options: SkillDeliveryOptions & { readonly ide?: AgenticIde } = {}): RizzdeckSkillFile[] {
  const inputs = resolveInputs(options)
  return compileRattorneySkills(
    inputs.deck,
    { config: inputs.config, features: inputs.features, tools: inputs.registry.tools, env: inputs.env },
    options.ide,
  )
}

/** The result of a delivery that follows a change of the configuration. */
export type SkillFollowUp =
  | { readonly kind: "skipped"; readonly reason: string }
  | { readonly kind: "synced"; readonly report: SkillSyncReport }
  | { readonly kind: "failed"; readonly error: string }

/**
 * Keep the skills in step after the configuration changed.
 *
 * Only a machine whose registry names `governedBy: "self"` gets its skills written again, into
 * the IDEs of the last delivery: a machine that never chose the standalone delivery gets no
 * skill folder written behind its back.
 */
export function followConfigChange(options: SkillDeliveryOptions = {}): SkillFollowUp {
  try {
    const env = options.env ?? process.env
    const registryPath = options.registryPath ?? cmoniqToolsPath(env)
    const registry = readCmoniqToolsRegistry(registryPath)
    const governance = skillGovernance(registry)
    if (governance.governedBy !== "self" || !governance.recorded) {
      return { kind: "skipped", reason: `the skills are governed by ${governance.governedBy}${governance.recorded ? "" : " (not recorded)"}` }
    }
    const ides = recordedIdes(registry.tools[RATTORNEY_TOOL], env)
    const report = fillRattorneySkills({ ...options, env, registryPath, ...(ides.length > 0 ? { ides } : {}) })
    return { kind: "synced", report }
  } catch (err) {
    return { kind: "failed", error: err instanceof Error ? err.message : String(err) }
  }
}
