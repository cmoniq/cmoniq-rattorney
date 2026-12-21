/**
 * The delivery of the skills of rattorney through rizzler (SRQ-RAT-156, SRQ-RAT-170).
 *
 * rizzler owns the delivery: it knows the IDEs of the machine, it writes the skill files into
 * the IDEs that rizzstructions does not serve, it writes the rizzplay into the store where
 * rizzstructions does serve them, and it keeps the record of what it wrote.
 *
 * rattorney brings what only it knows: the folder of its own rizzdeck and the files the deck
 * is compiled against - the configuration and charter of the user.
 */
import { cmoniqToolsPath, readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import {
  checkToolSkills,
  installToolSkills,
  removeToolSkills,
  type ToolCheckReport,
  type ToolInstallReport,
  type ToolRemoveReport,
} from "@cmoniq/cmoniq-rizzler"
import { loadConfig, loadFeatures } from "../charter/config.js"
import { rattorneySkillConfig, loadRattorneyRizzdeck, rattorneyRizzdeckDir, rizzdeckToolsOf } from "../skills/deck.js"
import { RATTORNEY_TOOL, rattorneyConfigFiles } from "../skills/registry-entry.js"

/** The tools of the machine, as the deck of rattorney reads them. */
function skillTools(env: NodeJS.ProcessEnv): Record<string, unknown> {
  const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
  return rizzdeckToolsOf(registry.tools)
}

/**
 * Install the skills of rattorney through rizzler.
 *
 * The install is the install of every Cmoniq tool: the record of rattorney in the registry of
 * the tools of the machine names the deck, the config files and every file rizzler wrote.
 *
 * A dry run writes nothing: the report names the files rizzler would write.
 */
export function installSkills(env: NodeJS.ProcessEnv = process.env, dryRun = false): ToolInstallReport {
  return installToolSkills({
    tool: RATTORNEY_TOOL,
    deck: loadRattorneyRizzdeck(),
    deckFolder: rattorneyRizzdeckDir(),
    configFiles: rattorneyConfigFiles(env),
    config: rattorneySkillConfig({ config: loadConfig(env), features: loadFeatures(env) }),
    tools: skillTools(env),
    dryRun,
    env,
  })
}

/**
 * Check the skills of rattorney against its deck.
 *
 * The check writes nothing: it names the files the deck gives and the machine lacks, the
 * files that hold another text and the files of the skills the deck no longer gives.
 */
export function checkSkills(env: NodeJS.ProcessEnv = process.env): ToolCheckReport {
  return checkToolSkills({
    tool: RATTORNEY_TOOL,
    deck: loadRattorneyRizzdeck(),
    deckFolder: rattorneyRizzdeckDir(),
    configFiles: rattorneyConfigFiles(env),
    config: rattorneySkillConfig({ config: loadConfig(env), features: loadFeatures(env) }),
    tools: skillTools(env),
    env,
  })
}

/**
 * Remove the skills of rattorney through rizzler.
 *
 * Every skill file and every rizzplay that rizzler recorded for rattorney is taken away; a
 * skill of the developer that rizzler never wrote stays as it is.
 */
export function removeSkills(env: NodeJS.ProcessEnv = process.env): ToolRemoveReport {
  return removeToolSkills({ tool: RATTORNEY_TOOL, env })
}
