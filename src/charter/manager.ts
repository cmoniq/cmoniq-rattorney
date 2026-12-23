import { existsSync } from "node:fs"
import { join } from "node:path"
import {
  cmoniqToolsPath,
  readCmoniqToolsRegistry,
  readJsonConfig,
  writeJsonConfigAtomic,
} from "@cmoniq/cmoniq-config"
import { KNOWN_ENFORCERS, SIMONS_CHARTER } from "./default-charter.js"
import {
  assertNoLegacyToml,
  charterPath,
  configDir,
  configPath,
  defaultConfig,
  LEGACY_CHARTER_FILE,
  loadConfig,
  loadFeatures,
  saveConfig,
} from "./config.js"
import {
  applyFeaturesToCharter,
  mergeFeatures,
  parseFeaturesTable,
  validateFeaturesInvariant,
  type FeaturesConfig,
} from "./features.js"
import {
  CHARTER_SCHEMA_VERSION,
  type Charter,
  type CharterAuditFinding,
  type Clause,
  type ClauseSection,
} from "./types.js"

export {
  charterPath,
  configDir,
  configPath,
  defaultConfig,
  loadConfig,
  loadFeatures,
  saveConfig,
}

const VALID_SECTIONS = new Set<ClauseSection>(["scope", "request-contract", "commit-gate", "worktree"])

/** Registry tool key for Reqcoon in `~/.config/cmoniq/cmoniq-tools.json` (SRQ-RAT-174). */
const REQCOON_REGISTRY_KEY = "reqcoon"

/**
 * Tells whether `reqcoon` is registered and enabled in the Cmoniq tools registry (SRQ-RAT-174).
 *
 * An absent `enabled` property on a registered tool means enabled; a missing registry file,
 * global `enabled: false`, missing `reqcoon` entry, or `tools.reqcoon.enabled: false` returns `false`.
 */
export function isReqcoonEnabledInRegistry(env: NodeJS.ProcessEnv = process.env): boolean {
  const registry = readCmoniqToolsRegistry(cmoniqToolsPath(env))
  if (registry.enabled === false) return false
  if (!Object.hasOwn(registry.tools, REQCOON_REGISTRY_KEY)) return false
  return registry.tools[REQCOON_REGISTRY_KEY]?.enabled !== false
}

/** Validate a parsed user charter before merging it with the shipped default. */
export function validateCharter(raw: Record<string, unknown>): { errors: string[]; parsed?: Partial<Charter> } {
  const errors: string[] = []
  if (raw.schema_version !== undefined) {
    if (typeof raw.schema_version !== "number" || raw.schema_version > CHARTER_SCHEMA_VERSION) {
      errors.push(`Unsupported charter schema_version: ${String(raw.schema_version)} (max ${CHARTER_SCHEMA_VERSION}).`)
    }
  }

  const featuresCheck = parseFeaturesTable(raw.features, "features")
  errors.push(...featuresCheck.errors)
  if (featuresCheck.errors.length === 0 && Object.keys(featuresCheck.partial).length > 0) {
    const invariant = validateFeaturesInvariant(mergeFeaturesSafe(featuresCheck.partial))
    if (invariant) errors.push(invariant)
  }

  const rawClauses = raw.clauses ?? raw.clause
  const clauses: Clause[] = []
  if (rawClauses !== undefined) {
    if (!Array.isArray(rawClauses)) {
      errors.push("`clauses` must be an array of objects.")
    } else {
      const seen = new Set<string>()
      for (const [i, item] of rawClauses.entries()) {
        if (!item || typeof item !== "object") {
          errors.push(`clauses[${i}] must be an object.`)
          continue
        }
        const entry = item as Record<string, unknown>
        const id = typeof entry.id === "string" ? entry.id.trim() : ""
        if (!id) {
          errors.push(`clause[${i}] is missing required field "id".`)
          continue
        }
        if (seen.has(id)) {
          errors.push(`Duplicate clause id "${id}".`)
          continue
        }
        seen.add(id)

        const isOverride = SIMONS_CHARTER.clauses.some((c) => c.id === id)
        const section = entry.section as ClauseSection | undefined
        if (section !== undefined && !VALID_SECTIONS.has(section)) {
          errors.push(`Clause "${id}" has unknown section "${String(section)}".`)
        }
        if (!isOverride) {
          if (!section) errors.push(`New clause "${id}" requires "section".`)
          if (typeof entry.title !== "string" || !entry.title.trim()) errors.push(`New clause "${id}" requires "title".`)
          if (typeof entry.text !== "string" || !entry.text.trim()) errors.push(`New clause "${id}" requires "text".`)
        }

        clauses.push({
          id,
          section: section ?? "request-contract",
          title: typeof entry.title === "string" ? entry.title : "",
          short: typeof entry.short === "string" ? entry.short : "",
          text: typeof entry.text === "string" ? entry.text : "",
          ...(typeof entry.enforced_by === "string" ? { enforced_by: entry.enforced_by } : {}),
          ...(typeof entry.limit === "number" ? { limit: entry.limit } : {}),
          ...(typeof entry.enabled === "boolean" ? { enabled: entry.enabled } : {}),
          ...(typeof entry.author === "string" ? { author: entry.author } : {}),
          source: "user",
        })
      }
    }
  }

  if (errors.length > 0) return { errors }
  return {
    errors: [],
    parsed: {
      schema_version: typeof raw.schema_version === "number" ? raw.schema_version : CHARTER_SCHEMA_VERSION,
      ...(typeof raw.name === "string" ? { name: raw.name } : {}),
      ...(typeof raw.author === "string" ? { author: raw.author } : {}),
      ...(typeof raw.license === "string" ? { license: raw.license } : {}),
      ...(Object.keys(featuresCheck.partial).length > 0 ? { features: featuresCheck.partial } : {}),
      clauses,
    },
  }
}

/** Merge a partial feature object with defaults without throwing, for collecting validation errors. */
function mergeFeaturesSafe(partial: Partial<FeaturesConfig>): FeaturesConfig {
  return {
    requests: partial.requests ?? true,
    tasks: partial.tasks ?? true,
    incidents: partial.incidents ?? true,
    memories: partial.memories ?? true,
    reqcoonLookup: partial.reqcoonLookup ?? true,
    commitGate: partial.commitGate ?? true,
    commitFormat: partial.commitFormat ?? false,
    worktrees: partial.worktrees ?? false,
    pipelineWait: partial.pipelineWait ?? false,
    documentationWarning: partial.documentationWarning ?? false,
    promptProvenance: partial.promptProvenance ?? true,
  }
}

/** Merge shipped defaults ("Default charter") with user overrides by clause `id`. */
export function mergeCharter(defaults: Charter, user?: Partial<Charter>): Charter {
  const byId = new Map<string, Clause>()
  const order: string[] = []
  for (const clause of defaults.clauses) {
    byId.set(clause.id, { ...clause, source: "default" })
    order.push(clause.id)
  }

  for (const override of user?.clauses ?? []) {
    const existing = byId.get(override.id)
    if (existing) {
      byId.set(override.id, {
        ...existing,
        ...(override.title ? { title: override.title } : {}),
        ...(override.short ? { short: override.short } : {}),
        ...(override.text ? { text: override.text } : {}),
        ...(override.section && override.section !== existing.section ? { section: override.section } : {}),
        ...(override.enforced_by !== undefined ? { enforced_by: override.enforced_by } : {}),
        ...(override.limit !== undefined ? { limit: override.limit } : {}),
        ...(override.enabled !== undefined ? { enabled: override.enabled } : {}),
        author: override.author || user?.author || existing.author,
        source: "user",
      })
    } else {
      byId.set(override.id, {
        ...override,
        enabled: override.enabled ?? true,
        short: override.short || override.text,
        author: override.author || user?.author || "user",
        source: "user",
      })
      order.push(override.id)
    }
  }

  return {
    schema_version: defaults.schema_version,
    name: user?.name || defaults.name,
    author: user?.author || defaults.author,
    license: defaults.license,
    ...(user?.features ? { features: user.features } : {}),
    clauses: order.map((id) => byId.get(id)!),
  }
}

/** Load effective charter (defaults merged with the user `charter.json`, filtered by active features). */
export function loadCharter(env: NodeJS.ProcessEnv = process.env): Charter {
  const file = charterPath(env)
  assertNoLegacyToml(join(configDir(env), LEGACY_CHARTER_FILE), file)
  let parsed: Partial<Charter> | undefined
  if (existsSync(file)) {
    const check = validateCharter(readJsonConfig(file))
    if (check.errors.length > 0) {
      throw new Error(`Invalid charter at ${file}:\n- ${check.errors.join("\n- ")}`)
    }
    parsed = check.parsed
  }
  const configFeatures = loadConfig(env).features
  const effectiveFeatures = mergeFeatures(parsed?.features, configFeatures)
  const merged = mergeCharter(SIMONS_CHARTER, parsed)
  return applyFeaturesToCharter(merged, effectiveFeatures, {
    reqcoonRegistered: isReqcoonEnabledInRegistry(env),
  })
}

/**
 * Write a starter `charter.json` into the user home (idempotent unless `force` is true).
 *
 * The starter holds the identity of the charter and nothing else: the shipped default
 * already carries every clause, and the feature toggles are set with `rattorney config`.
 */
export function initCharter(env: NodeJS.ProcessEnv = process.env, force = false): { path: string; created: boolean } {
  const file = charterPath(env)
  if (existsSync(file) && !force) return { path: file, created: false }
  writeJsonConfigAtomic(file, {
    schema_version: CHARTER_SCHEMA_VERSION,
    name: SIMONS_CHARTER.name,
    author: SIMONS_CHARTER.author,
  })
  return { path: file, created: true }
}

/** Audit charter clauses for habits (unenforced), unknown enforcers, or disabled enforced clauses. */
export function auditCharter(charter: Charter): CharterAuditFinding[] {
  const findings: CharterAuditFinding[] = []
  for (const clause of charter.clauses) {
    if (clause.enabled === false) {
      if (clause.enforced_by) {
        findings.push({
          clauseId: clause.id,
          kind: "disabled-enforced",
          message: `Clause "${clause.id}" is disabled in charter text, but names enforcer "${clause.enforced_by}".`,
        })
      }
      continue
    }
    if (!clause.enforced_by) {
      findings.push({
        clauseId: clause.id,
        kind: "habit-only",
        message: `Clause "${clause.id}" has no enforcer — it is a habit, not mechanically enforced.`,
      })
    } else if (!KNOWN_ENFORCERS.has(clause.enforced_by)) {
      findings.push({
        clauseId: clause.id,
        kind: "unknown-enforcer",
        message: `Clause "${clause.id}" binds to unknown enforcer "${clause.enforced_by}".`,
      })
    }
  }
  return findings
}

/** Render enabled clauses into markdown or compact one-line format (optional section filter). */
export function renderCharter(
  charter: Charter,
  options?: { short?: boolean; section?: ClauseSection },
): string {
  const clauses = charter.clauses.filter(
    (c) => c.enabled !== false && (!options?.section || c.section === options.section),
  )
  if (options?.short) {
    return clauses.map((c) => `- [${c.section}] ${c.short}`).join("\n")
  }
  const lines: string[] = [`# ${charter.name} (author: ${charter.author}, license: ${charter.license})`, ""]
  for (const c of clauses) {
    const tag = c.enforced_by ? `enforced by \`${c.enforced_by}\`` : "habit"
    const limit = typeof c.limit === "number" ? ` · limit ${c.limit}` : ""
    lines.push(`## ${c.title} (\`${c.id}\` · ${tag}${limit} · ${c.source ?? "default"})`)
    lines.push("")
    lines.push(c.text)
    lines.push("")
  }
  return lines.join("\n").trimEnd()
}
