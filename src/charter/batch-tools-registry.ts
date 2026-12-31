import { cmoniqToolsPath, readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"

/**
 * Registry tool keys in `~/.config/cmoniq/cmoniq-tools.json` that consume task batch markings.
 *
 * `quotapus-pro` computes batch room plans and `taskybara` claims and executes batch tasks.
 * Without either enabled, solo local MCP tool schemas omit the `batch` parameter.
 */
export const BATCH_TOOL_REGISTRY_KEYS: readonly string[] = ["quotapus-pro", "taskybara"]

/**
 * Tells whether at least one batch tool (`quotapus-pro` or `taskybara`) is registered and
 * enabled in `cmoniq-tools.json`.
 *
 * Throws on unreadable or malformed registry JSON. An absent `enabled` property on a
 * registered tool means enabled; a missing registry file or top-level `enabled: false`
 * returns `false`.
 */
export function isBatchToolEnabledInRegistry(env: NodeJS.ProcessEnv = process.env): boolean {
  const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
  if (registry.enabled === false) return false
  return BATCH_TOOL_REGISTRY_KEYS.some(
    (key) => Object.hasOwn(registry.tools, key) && registry.tools[key]?.enabled !== false,
  )
}

/**
 * Fail-safe check for whether a batch tool is registered and enabled in `cmoniq-tools.json`.
 *
 * Used by MCP `tools/list` schema filtering so a broken registry file never blocks server
 * startup or tool discovery.
 */
export function isBatchToolEnabledSafe(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return isBatchToolEnabledInRegistry(env)
  } catch {
    return false
  }
}
