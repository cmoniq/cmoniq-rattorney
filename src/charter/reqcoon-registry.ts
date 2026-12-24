import { cmoniqToolsPath, readCmoniqToolsRegistry } from "@cmoniq/cmoniq-config"
import type { FeaturesConfig } from "./features.js"

/** Registry tool key for Reqcoon in `~/.config/cmoniq/cmoniq-tools.json` (SRQ-RAT-174, SRQ-REQ-081). */
export const REQCOON_REGISTRY_KEY = "reqcoon"

/**
 * Tells whether `reqcoon` is registered and enabled in the Cmoniq tools registry (SRQ-RAT-174).
 *
 * Throws on unreadable/malformed registry JSON so explicit config/charter checks fail loudly.
 * An absent `enabled` property on a registered tool means enabled; a missing registry file,
 * global `enabled: false`, missing `reqcoon` entry, or `tools.reqcoon.enabled: false` returns `false`.
 */
export function isReqcoonEnabledInRegistry(env: NodeJS.ProcessEnv = process.env): boolean {
  const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
  if (registry.enabled === false) return false
  if (!Object.hasOwn(registry.tools, REQCOON_REGISTRY_KEY)) return false
  return registry.tools[REQCOON_REGISTRY_KEY]?.enabled !== false
}

/**
 * Fail-open check for whether `reqcoon` is registered and enabled in `cmoniq-tools.json`.
 *
 * Used by runtime hooks and MCP adapters so a broken registry file never causes standalone
 * sessions to ask for or enforce Reqcoon lookups.
 */
export function isReqcoonEnabledSafe(env: NodeJS.ProcessEnv = process.env): boolean {
  try {
    return isReqcoonEnabledInRegistry(env)
  } catch {
    return false
  }
}

/**
 * Tells whether Reqcoon requirement search/citation is active for this session (SRQ-REQ-081).
 *
 * Requires both `reqcoon` to be registered and enabled in `cmoniq-tools.json` AND `features.reqcoonLookup`
 * not to be explicitly turned off.
 */
export function isReqcoonActive(
  features?: FeaturesConfig,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (features && !features.reqcoonLookup) return false
  return isReqcoonEnabledSafe(env)
}
