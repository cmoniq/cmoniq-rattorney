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
  type CmoniqIdeHook,
  type CmoniqMcpServer,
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

/** The npm package name of rattorney. */
export const RATTORNEY_PACKAGE = "@cmoniq/cmoniq-rattorney"

/** Exported factory name for rattorney's default IDE session-contract hook. */
const RATTORNEY_HOOK_FACTORY = "createDefaultSessionContractTool"

/** Relative build path from the rizzdeck folder to the default IDE hook module. */
const RATTORNEY_HOOK_MODULE_REL = "../dist/src/adapters/create-default-session-contract-tool.js"

/** Hook identifier for rattorney's default IDE pre-reading read-budget hook (SRQ-RAT-140). */
const RATTORNEY_READ_BUDGET_HOOK_ID = "rattorney-read-budget"

/** Exported factory name for rattorney's default IDE pre-reading read-budget hook (SRQ-RAT-140). */
const RATTORNEY_READ_BUDGET_HOOK_FACTORY = "createDefaultReadBudgetTool"

/** Relative build path from the rizzdeck folder to the default IDE read-budget hook module. */
const RATTORNEY_READ_BUDGET_HOOK_MODULE_REL = "../dist/src/adapters/read-budget-tool.js"

/**
 * The permissions an agent needs to use rattorney: the tools of its MCP server.
 *
 * The entry of the tool names them, so that the plan of the settings of the agent reads them
 * from the tool that needs them and not from the personal file of the developer.
 */
export const RATTORNEY_AGENT_PERMISSIONS: AgentPermissions = [
  { kind: "mcp", resource: "rattorney/*", effect: "allow" },
]

/** Neutral MCP server declaration for `ide-adapter mcp` wiring. */
export const RATTORNEY_MCP_SERVER: CmoniqMcpServer = {
  command: "rattorney",
  args: ["mcp"],
  ideOverrides: {
    "claude-code": {
      alwaysLoad: true,
    },
    codex: {
      args: ["mcp", "--require-session"],
      enabledTools: [
        "read_request",
        "clarify_request",
        "validate_request",
        "list_session_requests",
        "get_request_thread",
        "focus_work",
      ],
      approvalMode: "approve",
    },
  },
}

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

/** Default IDE hook entries for rattorney's session-contract and read-budget tools (SRQ-RAT-140). */
export function rattorneyDefaultIdeHooks(rizzdeck: string = rattorneyRizzdeckDir()): readonly CmoniqIdeHook[] {
  return [
    {
      id: RATTORNEY_TOOL,
      entry: resolve(rizzdeck, RATTORNEY_HOOK_MODULE_REL),
      create: RATTORNEY_HOOK_FACTORY,
    },
    {
      id: RATTORNEY_READ_BUDGET_HOOK_ID,
      entry: resolve(rizzdeck, RATTORNEY_READ_BUDGET_HOOK_MODULE_REL),
      create: RATTORNEY_READ_BUDGET_HOOK_FACTORY,
    },
  ]
}

/** Whether the entry of rattorney already declares the expected MCP server. */
function namesMcpServer(entry: CmoniqToolEntry): boolean {
  return JSON.stringify(entry.mcpServer) === JSON.stringify(RATTORNEY_MCP_SERVER)
}

/** Whether the entry of rattorney already declares the expected IDE hooks. */
function namesIdeHooks(entry: CmoniqToolEntry, expected: readonly CmoniqIdeHook[]): boolean {
  const named = entry.ideHooks
  return (
    named !== undefined &&
    named.length === expected.length &&
    named.every(
      (hook, index) =>
        hook.id === expected[index]?.id &&
        hook.entry === expected[index]?.entry &&
        hook.create === expected[index]?.create &&
        hook.enabled === expected[index]?.enabled,
    )
  )
}

/** Options controlling how rattorney updates its registry entry. */
export interface RegisterRattorneyOptions {
  /** Keep any pre-existing non-empty `ideHooks` array instead of replacing it with the default hook. */
  readonly preserveIdeHooks?: boolean
}

/**
 * Record rattorney in the registry of the tools of the machine.
 *
 * Writes package, rizzdeck, config files, push function, agent permissions, and default IDE hooks.
 */
export function registerRattorney(
  env: NodeJS.ProcessEnv = process.env,
  registryPath: string = cmoniqToolsPath(env),
  options: RegisterRattorneyOptions = {},
): boolean {
  const entry = readCmoniqToolsRegistry(registryPath).tools[RATTORNEY_TOOL] ?? {}
  const rizzdeck = rattorneyRizzdeckDir()
  const configFiles = rattorneyConfigFiles(env)
  // Use the stable build path even when a versioned CLI registers the deck.
  const pushFunction = { entry: resolve(rizzdeck, "../dist/src/skills/sync.js"), push: "pushRattorneyRizzplay" }
  const ideHooks =
    options.preserveIdeHooks && Array.isArray(entry.ideHooks) && entry.ideHooks.length > 0
      ? entry.ideHooks
      : rattorneyDefaultIdeHooks(rizzdeck)
  if (
    entry.package === RATTORNEY_PACKAGE &&
    entry.rizzdeck === rizzdeck &&
    namesConfigFiles(entry, configFiles) &&
    entry.pushFunction?.entry === pushFunction.entry &&
    entry.pushFunction.push === pushFunction.push &&
    namesAgentPermissions(entry) &&
    namesMcpServer(entry) &&
    namesIdeHooks(entry, ideHooks)
  ) {
    return false
  }
  upsertCmoniqToolEntry(registryPath, RATTORNEY_TOOL, {
    ...entry,
    package: RATTORNEY_PACKAGE,
    rizzdeck,
    configFiles,
    pushFunction,
    agentPermissions: RATTORNEY_AGENT_PERMISSIONS,
    mcpServer: RATTORNEY_MCP_SERVER,
    ideHooks,
  })
  return true
}

/**
 * Record the rizzdeck and the config file of rattorney in its entry of the registry.
 *
 * Preserves existing custom fields and fails open with a warning when the registry cannot be read.
 */
export function recordRattorneyDeck(
  env: NodeJS.ProcessEnv = process.env,
  registryPath: string = cmoniqToolsPath(env),
): boolean {
  try {
    const entry = readCmoniqToolsRegistry(registryPath).tools[RATTORNEY_TOOL]
    // rattorney never registers itself: the entry of a tool is written by whoever installs it.
    if (entry === undefined) return false
    return registerRattorney(env, registryPath, { preserveIdeHooks: true })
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
