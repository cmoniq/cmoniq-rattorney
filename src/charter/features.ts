import type { Charter, Clause } from "./types.js"

/**
 * Individual feature toggles of rattorney (SRQ-RAT-148).
 *
 * Every feature is toggled directly — there are no bundled presets or packs.
 * Read-budget enforcement and 4-ears reading fields stay active whenever `requests` is enabled.
 */

export const FEATURE_KEYS = [
  "requests",
  "tasks",
  "incidents",
  "memories",
  "reqcoonLookup",
  "commitGate",
  "commitFormat",
  "worktrees",
  "pipelineWait",
  "documentationWarning",
  "promptProvenance",
] as const

export type FeatureKey = (typeof FEATURE_KEYS)[number]

export interface FeaturesConfig {
  /** Request contract lifecycle (always includes read budget and 4-ears reading fields). */
  requests: boolean
  /** Task queue, claims/leases, dependencies, and verification checklists. */
  tasks: boolean
  /** Incident tracking and repair-task linking. */
  incidents: boolean
  /** Immutable memory store and search. */
  memories: boolean
  /** Reqcoon pre-reading lookup refusal and requirement-ID validation on requests. */
  reqcoonLookup: boolean
  /** Git commit approval token and push ledger hooks (`pre-commit`, `post-commit`, `pre-push`). */
  commitGate: boolean
  /** Optional declarative `commit-msg` syntax & area-prefix gate (requires `commitGate = true`). */
  commitFormat: boolean
  /** Linked worktree session isolation and safe branch landing (`rattorney worktree` / `rattorney land`). */
  worktrees: boolean
  /** The wait of a landing for the status of the landed commit (SRQ-RAT-166). */
  pipelineWait: boolean
  /** Warning after a landing about commits that change behaviour without documentation (requires `commitFormat = true`). */
  documentationWarning: boolean
  /** The source of each field of a message: the agentic IDE and the field of its payload (SRQ-RAT-176). */
  promptProvenance: boolean
}

export const DEFAULT_FEATURES: Readonly<FeaturesConfig> = {
  requests: true,
  tasks: true,
  incidents: true,
  memories: true,
  reqcoonLookup: true,
  commitGate: true,
  commitFormat: false,
  worktrees: false,
  pipelineWait: false,
  documentationWarning: false,
  promptProvenance: true,
}

/** Optional clause added to the effective charter only when `commitFormat` is enabled. */
export const COMMIT_FORMAT_CLAUSE: Clause = {
  id: "commit.format-gate",
  section: "commit-gate",
  title: "Commit Format Gate",
  short: "Commit messages and changed path areas must satisfy the repository's declared commit-format rules.",
  text: "When commit-format rules are declared for the repository, every non-git-composed commit must follow the declared commit header syntax and keep area-prefixed changes within their configured paths.",
  enforced_by: "gate.commit-format",
  enabled: true,
  author: "rattorney",
  source: "default",
}

/** Optional clause added to the effective charter only when `worktrees` is enabled. */
export const WORKTREES_CLAUSE: Clause = {
  id: "worktree.linked-session",
  section: "worktree",
  title: "Linked Worktree & Safe Landing",
  short: "Do implementation work in a linked worktree and land branches through `rattorney land`.",
  text: "Create a linked worktree (`rattorney worktree create`) for branch changes instead of editing the primary checkout directly, and land finished branches through `rattorney land`.",
  enforced_by: "gate.worktree-land",
  enabled: true,
  author: "rattorney",
  source: "default",
}

const FEATURE_KEY_SET = new Set<string>(FEATURE_KEYS)

const CLI_FLAG_TO_FEATURE: Readonly<Record<string, FeatureKey>> = {
  requests: "requests",
  tasks: "tasks",
  incidents: "incidents",
  memories: "memories",
  "reqcoon-lookup": "reqcoonLookup",
  reqcoonLookup: "reqcoonLookup",
  "commit-gate": "commitGate",
  commitGate: "commitGate",
  "commit-format": "commitFormat",
  commitFormat: "commitFormat",
  worktrees: "worktrees",
  "pipeline-wait": "pipelineWait",
  pipelineWait: "pipelineWait",
  "documentation-warning": "documentationWarning",
  documentationWarning: "documentationWarning",
  "prompt-provenance": "promptProvenance",
  promptProvenance: "promptProvenance",
}

/** Resolve a CLI flag or feature name to its canonical `FeatureKey`. */
export function resolveFeatureKey(raw: string): FeatureKey | undefined {
  return CLI_FLAG_TO_FEATURE[raw.trim()]
}

/** Validate and parse a `features` object without silent fallbacks. */
export function parseFeaturesTable(
  raw: unknown,
  sourceLabel: string,
): { errors: string[]; partial: Partial<FeaturesConfig> } {
  if (raw === undefined) return { errors: [], partial: {} }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { errors: [`"${sourceLabel}" must be a JSON object.`], partial: {} }
  }
  const errors: string[] = []
  const partial: Partial<FeaturesConfig> = {}
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!FEATURE_KEY_SET.has(key)) {
      errors.push(
        `Unknown feature "${key}" in "${sourceLabel}" — valid features: ${FEATURE_KEYS.join(", ")}.`,
      )
      continue
    }
    if (typeof value !== "boolean") {
      errors.push(
        `Feature "${key}" in "${sourceLabel}" must be a boolean (true or false), got ${JSON.stringify(value)}.`,
      )
      continue
    }
    partial[key as FeatureKey] = value
  }
  return { errors, partial }
}

/** Validate cross-feature invariants (`commitFormat` requires `commitGate`, `documentationWarning` requires `commitFormat`). */
export function validateFeaturesInvariant(features: FeaturesConfig): string | undefined {
  if (features.commitFormat && !features.commitGate) {
    return (
      'Feature "commitFormat" cannot be enabled while "commitGate" is disabled. ' +
      'Set "commitGate = true" or disable "commitFormat = false".'
    )
  }
  if (features.documentationWarning && !features.commitFormat) {
    return (
      'Feature "documentationWarning" cannot be enabled while "commitFormat" is disabled. ' +
      'Set "commitFormat = true" or disable "documentationWarning = false".'
    )
  }
  return undefined
}

/** Merge feature layers over `DEFAULT_FEATURES` and enforce cross-feature invariants. */
export function mergeFeatures(
  ...layers: ReadonlyArray<Partial<FeaturesConfig> | undefined>
): FeaturesConfig {
  const merged: FeaturesConfig = { ...DEFAULT_FEATURES }
  for (const layer of layers) {
    if (!layer) continue
    for (const key of FEATURE_KEYS) {
      if (typeof layer[key] === "boolean") {
        merged[key] = layer[key]
      }
    }
  }
  const invariantError = validateFeaturesInvariant(merged)
  if (invariantError) throw new Error(invariantError)
  return merged
}

/** Environment context evaluated alongside feature toggles when resolving the effective charter. */
export interface CharterFeatureContext {
  /** Whether `reqcoon` is registered and enabled in the Cmoniq tools registry (SRQ-RAT-174). */
  readonly reqcoonRegistered?: boolean
}

/**
 * Filter charter clauses to match active feature toggles and sibling tool registration.
 *
 * Clauses belonging to disabled features or unregistered sibling tools are omitted rather than
 * marked `enabled = false` so `rattorney charter audit` stays clean without false
 * `disabled-enforced` findings.
 */
export function applyFeaturesToCharter(
  charter: Charter,
  features: FeaturesConfig,
  context?: CharterFeatureContext,
): Charter {
  const reqcoonEnabled = context?.reqcoonRegistered !== false
  const clauses = charter.clauses.filter((clause) => {
    if (!features.requests && (clause.section === "scope" || clause.section === "request-contract")) {
      return false
    }
    if ((!features.reqcoonLookup || !reqcoonEnabled) && clause.id === "contract.requirement-search") {
      return false
    }
    if (!features.commitGate && clause.section === "commit-gate") {
      return false
    }
    if (!features.commitFormat && clause.id === COMMIT_FORMAT_CLAUSE.id) {
      return false
    }
    if (!features.worktrees && (clause.section === "worktree" || clause.id === WORKTREES_CLAUSE.id)) {
      return false
    }
    return true
  })

  if (features.commitFormat && !clauses.some((clause) => clause.id === COMMIT_FORMAT_CLAUSE.id)) {
    clauses.push({ ...COMMIT_FORMAT_CLAUSE })
  }
  if (features.worktrees && !clauses.some((clause) => clause.id === WORKTREES_CLAUSE.id)) {
    clauses.push({ ...WORKTREES_CLAUSE })
  }

  return { ...charter, clauses }
}
