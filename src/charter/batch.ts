import { isPlainObject } from "@cmoniq/cmoniq-config"
import type { BatchConfig, BatchModelRule } from "./types.js"

/**
 * The `batch` section of a configuration: the rules that choose the model of a batch task.
 *
 * The section is read like the features: a value that is not what it must be is a refusal
 * that names its key, never a silent fallback. A rule that names no project or no model
 * decides nothing, and a decision that decides nothing is a mistake of the author of the
 * configuration (SRQ-RAT-160).
 */

/** The outcome of reading the `batch` section of a configuration. */
export interface BatchConfigRead {
  /** The errors of the section - every one of them names the key it is about. */
  errors: string[]
  /** The section as it was read - empty when it holds nothing usable. */
  batch: BatchConfig
}

/**
 * Read the `batch` section of a configuration.
 *
 * @param raw the section as it stands in the file.
 * @param sourceLabel the name of the section - every error names it.
 */
export function parseBatchConfig(raw: unknown, sourceLabel: string): BatchConfigRead {
  if (raw === undefined) return { errors: [], batch: {} }
  if (!isPlainObject(raw)) {
    return { errors: [`"${sourceLabel}" must be a JSON object.`], batch: {} }
  }
  const errors: string[] = []
  const batch: BatchConfig = {}

  const defaultModel = raw["default_model"]
  if (defaultModel !== undefined) {
    if (typeof defaultModel !== "string" || defaultModel.trim() === "") {
      errors.push(`"${sourceLabel}.default_model" must name a model.`)
    } else {
      batch.default_model = defaultModel.trim()
    }
  }

  const rules = raw["model_rules"]
  if (rules !== undefined) {
    if (!Array.isArray(rules)) {
      errors.push(`"${sourceLabel}.model_rules" must be a list of rules.`)
    } else {
      const read: BatchModelRule[] = []
      rules.forEach((entry, index) => {
        const key = `${sourceLabel}.model_rules[${index}]`
        const problems = readRule(entry, key)
        if (problems.length > 0) errors.push(...problems)
        else read.push(normalizeRule(entry as Record<string, unknown>))
      })
      if (read.length > 0) batch.model_rules = read
    }
  }

  return { errors, batch }
}

/**
 * Read one rule of the models.
 *
 * @param entry the rule as it stands in the file.
 * @param key the name of the rule - every problem of it names the key.
 * @returns the problems of the rule, empty when the rule is usable.
 */
function readRule(entry: unknown, key: string): string[] {
  if (!isPlainObject(entry)) return [`"${key}" must be a JSON object.`]
  const problems: string[] = []
  const projects = entry["projects"]
  if (!Array.isArray(projects) || projects.length === 0) {
    problems.push(`"${key}.projects" must be a list of at least one project.`)
  } else if (projects.some((project) => typeof project !== "string" || project.trim() === "")) {
    problems.push(`"${key}.projects" must name every project it holds.`)
  }
  const model = entry["model"]
  if (typeof model !== "string" || model.trim() === "") {
    problems.push(`"${key}.model" must name a model.`)
  }
  return problems
}

/** The rule of the models with the names of the projects and the model trimmed. */
function normalizeRule(entry: Record<string, unknown>): BatchModelRule {
  const projects = (entry["projects"] as string[]).map((project) => project.trim())
  return { projects, model: (entry["model"] as string).trim() }
}
