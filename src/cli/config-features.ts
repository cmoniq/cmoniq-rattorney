import {
  loadCharterFeatures,
  loadConfig,
  saveConfig,
} from "../charter/config.js"
import {
  FEATURE_KEYS,
  mergeFeatures,
  type FeatureKey,
  type FeaturesConfig,
} from "../charter/features.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage, usageRefusal } from "../logging/refusal-message.js"

/**
 * The feature toggles of the `rattorney config` command group (SRQ-RAT-148).
 *
 * The toggles live in `config.json` and `charter.json`; the CLI writes them, so nobody
 * edits the file by hand. The toggles are `requests`, `tasks`, `incidents`, `memories`,
 * `reqcoonLookup`, `commitGate`, `commitFormat`, `worktrees`, `pipelineWait`,
 * `documentationWarning`, and `promptProvenance`.
 */

const FEATURE_FLAGS: ReadonlyArray<{ readonly flag: string; readonly key: FeatureKey }> = [
  { flag: "requests", key: "requests" },
  { flag: "tasks", key: "tasks" },
  { flag: "incidents", key: "incidents" },
  { flag: "memories", key: "memories" },
  { flag: "reqcoon-lookup", key: "reqcoonLookup" },
  { flag: "commit-gate", key: "commitGate" },
  { flag: "commit-format", key: "commitFormat" },
  { flag: "worktrees", key: "worktrees" },
  { flag: "pipeline-wait", key: "pipelineWait" },
  { flag: "documentation-warning", key: "documentationWarning" },
  { flag: "prompt-provenance", key: "promptProvenance" },
]

/** The flag of every feature, so a refusal can name the flag of the feature the caller named. */
const FEATURE_FLAG_BY_KEY = new Map(FEATURE_FLAGS.map((entry) => [entry.key, entry.flag]))

/** The value of a feature: only `true` and `false` are a value, everything else is a refusal. */
export function parseFeatureValue(
  raw: string | boolean,
  flag: string,
): { ok: true; value: boolean } | { ok: false; error: string } {
  if (typeof raw === "boolean") {
    return {
      ok: false,
      error: `Flag --${flag} requires an explicit value (true or false). Example: rattorney config set --${flag} false`,
    }
  }
  const value = raw.trim().toLowerCase()
  if (value === "true" || value === "on" || value === "1") return { ok: true, value: true }
  if (value === "false" || value === "off" || value === "0") return { ok: true, value: false }
  return {
    ok: false,
    error: `Invalid value "${raw}" for --${flag} — expected true or false.`,
  }
}

/** The lines of the text answer that name every toggle and its state. */
export function formatFeaturesLines(features: FeaturesConfig): string[] {
  return FEATURE_KEYS.map((key) => `  ${key}: ${features[key]}`)
}

/** The feature a name holds - the key of the feature, when the name is one. */
function resolveFeatureKey(name: string): FeatureKey | undefined {
  const normalized = name.trim().replace(/[-_]/g, "").toLowerCase()
  return FEATURE_KEYS.find((key) => key.toLowerCase() === normalized)
}

/** The name of a feature key in the spelling the flags use. */
function featureFlagName(key: FeatureKey): string {
  return FEATURE_FLAG_BY_KEY.get(key) ?? key
}

/** Write the feature toggles and return the effective flags. */
function writeFeatures(
  updates: Partial<FeaturesConfig>,
  env: NodeJS.ProcessEnv,
): { readonly path: string; readonly features: FeaturesConfig } {
  const cfg = loadConfig(env)
  const charterFeatures = loadCharterFeatures(env)
  const nextConfigFeatures: Partial<FeaturesConfig> = {
    ...(cfg.features ?? {}),
    ...updates,
  }
  const effective = mergeFeatures(charterFeatures, nextConfigFeatures)
  const savedPath = saveConfig({ ...cfg, features: nextConfigFeatures }, env)
  return { path: savedPath, features: effective }
}

/**
 * The feature toggles of the `config set` form that carries the flags.
 *
 * A flag without a value is a refusal: the caller says which toggle and says what it
 * becomes.
 */
export function runConfigSetFeatures(
  flags: Record<string, string | boolean>,
  env: NodeJS.ProcessEnv,
  json: boolean,
): number {
  const updates: Partial<FeaturesConfig> = {}
  let changed = 0
  for (const { flag, key } of FEATURE_FLAGS) {
    if (flags[flag] === undefined) continue
    const parsed = parseFeatureValue(flags[flag], flag)
    if (!parsed.ok) {
      reportRefusal(
        refusalMessage({ verdict: "REFUSED: invalid feature value.", cause: parsed.error }),
        CLI_REFUSED,
      )
      return 2
    }
    updates[key] = parsed.value
    changed += 1
  }
  if (changed === 0) {
    reportRefusal(
      usageRefusal(
        "config set",
        "rattorney config set [--requests true|false] [--tasks true|false] [--incidents true|false] [--memories true|false] [--reqcoon-lookup true|false] [--commit-gate true|false] [--commit-format true|false] [--worktrees true|false] [--pipeline-wait true|false] [--json]",
      ),
      CLI_REFUSED,
    )
    return 2
  }

  try {
    const { path, features } = writeFeatures(updates, env)
    if (json) {
      printResult(JSON.stringify({ configPath: path, features }, null, 2))
      return 0
    }
    printResult([`Updated ${path}`, "Features:", ...formatFeaturesLines(features)].join("\n"))
    return 0
  } catch (err) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: configuration update rejected.",
        cause: err instanceof Error ? err.message : String(err),
      }),
      CLI_REFUSED,
    )
    return 1
  }
}

/** The `rattorney config feature` subcommand: one toggle. */
export function runConfigFeature(
  positional: readonly string[],
  env: NodeJS.ProcessEnv,
  json: boolean,
): number {
  if (positional.length !== 2) {
    reportRefusal(
      usageRefusal(
        "config feature",
        "rattorney config feature <name> <true|false>   (example: rattorney config feature worktrees true)",
      ),
      CLI_REFUSED,
    )
    return 2
  }
  const [name, rawValue] = positional
  const key = resolveFeatureKey(name)
  if (!key) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: "${name}" is not a feature.`,
        cause: `The features are: ${FEATURE_KEYS.join(", ")}.`,
        wayOut: "  rattorney config feature <name> <true|false>",
      }),
      CLI_REFUSED,
    )
    return 2
  }
  const parsed = parseFeatureValue(rawValue, featureFlagName(key))
  if (!parsed.ok) {
    reportRefusal(
      refusalMessage({ verdict: "REFUSED: invalid feature value.", cause: parsed.error }),
      CLI_REFUSED,
    )
    return 2
  }
  try {
    const { path, features } = writeFeatures({ [key]: parsed.value }, env)
    if (json) {
      printResult(JSON.stringify({ configPath: path, features }, null, 2))
      return 0
    }
    printResult(
      [`Updated ${path}`, "Features:", ...formatFeaturesLines(features)].join("\n"),
    )
    return 0
  } catch (err) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: configuration update rejected.",
        cause: err instanceof Error ? err.message : String(err),
      }),
      CLI_REFUSED,
    )
    return 1
  }
}
