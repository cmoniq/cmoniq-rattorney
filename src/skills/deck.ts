/**
 * The rizzdeck of rattorney and the context it is compiled against (SRQ-RAT-155).
 *
 * The usage skills of rattorney are not written by hand: the rizzdeck is their one source, and
 * `@cmoniq/cmoniq-rizzler` compiles it against the configuration of the machine. A feature that is
 * off therefore has no skill and no line in another skill - the agent never reads an instruction
 * for a command that refuses it.
 */
import { existsSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  loadRizzdeck,
  validateRizzdeck,
  type Rizzdeck,
  type RizzdeckContext,
  type RizzdeckSurface,
} from "@cmoniq/cmoniq-rizzler"
import { mcpServerWired, type AgenticIde } from "@cmoniq/cmoniq-ide-adapter"
import type { AttorneyConfig } from "../charter/types.js"
import type { FeaturesConfig } from "../charter/features.js"

/** The folder of the rizzdeck in a package, a checkout or a published build. */
const DECK_FOLDER = "rizzdeck"

/** The file that marks the folder of the rizzdeck. */
const DECK_FILE = "rizzdeck.json"

/** How far above the module the folder of the rizzdeck may lie. */
const MAX_LEVELS_UP = 5

/**
 * The folder of the rizzdeck of rattorney.
 *
 * The module lives in `dist/src/skills` of the package and in `dist/build-<id>/src/skills` of a
 * published build, so the folder is found by walking up from the module to the first folder
 * that holds `rizzdeck/rizzdeck.json`.
 */
export function rattorneyRizzdeckDir(start: string = dirname(fileURLToPath(import.meta.url))): string {
  let current = start
  for (let level = 0; level <= MAX_LEVELS_UP; level += 1) {
    const candidate = join(current, DECK_FOLDER)
    if (existsSync(join(candidate, DECK_FILE))) return candidate
    const parent = dirname(current)
    if (parent === current) break
    current = parent
  }
  throw new Error(
    `ERROR: the rizzdeck of rattorney was not found above ${start}.\n` +
      `  The package ships it as ${DECK_FOLDER}/${DECK_FILE}; reinstall the package or rebuild it.`,
  )
}

/** Load and validate the rizzdeck of rattorney. */
export function loadRattorneyRizzdeck(dir: string = rattorneyRizzdeckDir()): Rizzdeck {
  const deck = loadRizzdeck(dir)
  validateRizzdeck(deck)
  return deck
}

/**
 * The surface rattorney offers in an IDE.
 *
 * The tools of rattorney reach an IDE through its wiring: OpenCode carries them in its plugin,
 * Antigravity and Claude Code through the MCP server of rattorney. An IDE that is not wired gets
 * the commands only - an IDE that offers no tool must never be told to call one.
 */
export function ideSurface(ide: AgenticIde, env: NodeJS.ProcessEnv = process.env): RizzdeckSurface {
  return mcpServerWired(ide, "rattorney", env) ? "tools+cli" : "cli"
}

/**
 * The tools of the machine, as the predicates of the rizzdeck read them.
 *
 * A tool of the registry is enabled unless its entry says `enabled: false`, so the predicate
 * `tools.<name>.enabled` reads `true` for a registered tool; a tool the registry does not hold
 * reads as not there.
 */
export function rizzdeckToolsOf(registryTools: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const tools: Record<string, unknown> = {}
  for (const [name, entry] of Object.entries(registryTools)) {
    const fields = typeof entry === "object" && entry !== null && !Array.isArray(entry) ? (entry as Record<string, unknown>) : {}
    tools[name] = { ...fields, enabled: fields["enabled"] !== false }
  }
  return tools
}

/** What a compilation of the rizzdeck of rattorney depends on. */
export interface RattorneyDeckInput {
  readonly config: Pick<AttorneyConfig, "store">
  readonly features: FeaturesConfig
  /** The tools of the machine, as the registry holds them. */
  readonly tools: Readonly<Record<string, unknown>>
  /** The IDE the skills are compiled for; without one the skills name only commands. */
  readonly ide?: AgenticIde
  /** The environment of the machine; the wiring of the IDE is read from it. */
  readonly env?: NodeJS.ProcessEnv
}

/**
 * The config of the tool: the features of the charter and the shape of the store.
 *
 * The config carries the features and the shape of the store - the backend and the offline cache -
 * and nothing else: a URL, a user or a token of the store never reaches a skill. rizzler compiles
 * the rizzdeck of rattorney against this config, so that the skills of rattorney say what the
 * machine of the moment does.
 */
export function rattorneySkillConfig(input: {
  readonly config: Pick<AttorneyConfig, "store">
  readonly features: FeaturesConfig
}): Record<string, unknown> {
  return {
    features: { ...input.features },
    store: { backend: input.config.store.backend, offline_cache: input.config.store.offline_cache === true },
  }
}

/**
 * The context of a compilation of the rizzdeck of rattorney.
 *
 * The configuration carries the features and the shape of the store - the backend and the
 * offline cache - and nothing else: a URL, a user or a token of the store never reaches a skill.
 */
export function rattorneyRizzdeckContext(input: RattorneyDeckInput): RizzdeckContext {
  const target =
    input.ide === undefined ? { surface: "cli" as const } : { ide: input.ide, surface: ideSurface(input.ide, input.env) }
  return {
    config: rattorneySkillConfig(input),
    tools: rizzdeckToolsOf(input.tools),
    target,
  }
}
