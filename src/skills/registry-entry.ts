/**
 * The entry of rattorney in the registry of the tools of the machine (SRQ-RAT-156).
 *
 * rizzstructions calls the writer of a tool it governs, and it
 * finds the deck and the configuration of the tool in the registry of the tools. The entry of
 * rattorney therefore names the folder of its rizzdeck and its config file whoever governs the
 * skills: on a machine where rizzstructions governs them there is no delivery of rattorney to
 * read them from.
 */
import {
  cmoniqToolsPath,
  readCmoniqToolsRegistry,
  upsertCmoniqToolEntry,
  type AgentPermissions,
  type CmoniqToolEntry,
} from "@cmoniq/cmoniq-config"
import { resolve } from "node:path"
import { charterPath, configPath } from "../charter/config.js"
import { SKILLS_REGISTRY_WARNED } from "../logging/events.js"
import { causeOf, reportWarning } from "../logging/output.js"
import { warningMessage } from "../logging/refusal-message.js"
import { rattorneyRizzdeckDir } from "./deck.js"

/** The name of rattorney in the registry of the tools of the machine. */
export const RATTORNEY_TOOL = "rattorney"

/**
 * The permissions an agent needs to use rattorney: the tools of its MCP server.
 *
 * The entry of the tool names them, so that the plan of the settings of the agent reads them
 * from the tool that needs them and not from the personal file of the developer.
 */
export const RATTORNEY_AGENT_PERMISSIONS: AgentPermissions = [
  { kind: "mcp", resource: "rattorney/*", effect: "allow" },
]

/**
 * Record the permissions of rattorney in its entry of the registry of the tools of the machine.
 *
 * Every other field of the entry and every other tool of the registry stay as they are. A
 * registry that holds no entry of rattorney is left as it is: rattorney is not installed on
 * this machine.
 *
 * @returns whether the entry was written.
 */
export function registerRattorneyPermissions(
  env: NodeJS.ProcessEnv = process.env,
  registryPath: string = cmoniqToolsPath(env),
): boolean {
  const entry = readCmoniqToolsRegistry(registryPath).tools[RATTORNEY_TOOL]
  if (entry === undefined) return false
  if (namesAgentPermissions(entry)) return false
  upsertCmoniqToolEntry(registryPath, RATTORNEY_TOOL, {
    ...entry,
    agentPermissions: RATTORNEY_AGENT_PERMISSIONS,
  })
  return true
}

export function rattorneyConfigFiles(env: NodeJS.ProcessEnv): string[] {
  return [configPath(env), charterPath(env)]
}

/** Whether the entry of rattorney names exactly these config files. */
function namesConfigFiles(entry: CmoniqToolEntry, configFiles: readonly string[]): boolean {
  const named = entry.configFiles
  return (
    named !== undefined &&
    named.length === configFiles.length &&
    named.every((file, index) => file === configFiles[index])
  )
}

/** Whether the entry of rattorney names exactly these permissions. */
function namesAgentPermissions(entry: CmoniqToolEntry): boolean {
  const named = entry.agentPermissions
  return (
    named !== undefined &&
    named.length === RATTORNEY_AGENT_PERMISSIONS.length &&
    named.every(
      (permission, index) =>
        permission.kind === RATTORNEY_AGENT_PERMISSIONS[index]?.kind &&
        permission.resource === RATTORNEY_AGENT_PERMISSIONS[index]?.resource &&
        permission.effect === RATTORNEY_AGENT_PERMISSIONS[index]?.effect,
    )
  )
}

/**
 * Record rattorney in the registry of the tools of the machine.
 *
 * The installer of rattorney writes the entry: it names the folder of the rizzdeck of rattorney
 * and the configuration of the user, so that whoever governs the skills of rattorney finds them.
 *
 * The entry is written before the delivery of the skills and not with it: the registry of the
 * machine is an input of the compilation, and an entry that appears with the delivery would move
 * the hash of the inputs on the next run - the second install would write where the first one
 * did not.
 *
 * @returns whether the entry was written.
 */
export function registerRattorney(
  env: NodeJS.ProcessEnv = process.env,
  registryPath: string = cmoniqToolsPath(env),
): boolean {
  const entry = readCmoniqToolsRegistry(registryPath).tools[RATTORNEY_TOOL] ?? {}
  const rizzdeck = rattorneyRizzdeckDir()
  const configFiles = rattorneyConfigFiles(env)
  // Use the stable build path even when a versioned CLI registers the deck.
  const pushFunction = { entry: resolve(rizzdeck, "../dist/src/skills/sync.js"), push: "pushRattorneyRizzplay" }
  if (entry.rizzdeck === rizzdeck && namesConfigFiles(entry, configFiles) &&
      entry.pushFunction?.entry === pushFunction.entry && entry.pushFunction.push === pushFunction.push &&
      namesAgentPermissions(entry)) return false
  upsertCmoniqToolEntry(registryPath, RATTORNEY_TOOL, {
    ...entry,
    rizzdeck,
    configFiles,
    pushFunction,
    agentPermissions: RATTORNEY_AGENT_PERMISSIONS,
  })
  return true
}

/**
 * Record the rizzdeck and the config file of rattorney in its entry of the registry.
 *
 * Every other field of the entry and every other tool of the registry stay as they are, and an
 * entry that already names the two is not written again. A registry that cannot be read is no
 * error for the caller: the deck is worth recording, the registry is not worth a refusal of the
 * command that records it.
 *
 * @returns whether the entry was written.
 */
export function recordRattorneyDeck(
  env: NodeJS.ProcessEnv = process.env,
  registryPath: string = cmoniqToolsPath(env),
): boolean {
  try {
    const entry = readCmoniqToolsRegistry(registryPath).tools[RATTORNEY_TOOL]
    // rattorney never registers itself: the entry of a tool is written by whoever installs it.
    if (entry === undefined) return false
    return registerRattorney(env, registryPath)
  } catch (err) {
    const cause = causeOf(err)
    reportWarning(
      warningMessage("the rizzdeck of rattorney was not recorded in the registry of the tools.", cause.message),
      SKILLS_REGISTRY_WARNED,
      cause,
    )
    return false
  }
}
