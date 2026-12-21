import { resolve } from "node:path"
import { configPath, loadConfig, loadFeatures, saveConfig } from "../charter/config.js"
import { PASSWORD_KEY } from "../charter/types.js"
import { migrateConfigs, repoMigrationEntries, userMigrationEntries } from "../charter/migrate.js"
import { CLI_REFUSED } from "../logging/events.js"
import { printResult, reportRefusal } from "../logging/output.js"
import { refusalMessage, usageRefusal } from "../logging/refusal-message.js"
import { boolFlag, parseArgs, strFlag } from "./args.js"
import { runConfigFeature, runConfigSetFeatures } from "./config-features.js"
import {
  nearestStoreKey,
  parseStoreValue,
  STORE_VALUE_KEYS,
  storeValueSpec,
} from "./config-values.js"
import { splitJsonFlag } from "./json-flag.js"
import { followConfigChangeWithSkills } from "./skills-commands.js"

/**
 * The `rattorney config` command group (SRQ-RAT-148, SRQ-RAT-154).
 *
 * Shows the resolved configuration (with the secrets redacted), writes the values of the
 * store, turns the feature toggles and moves the legacy TOML configurations to JSON. Every
 * subcommand prints a machine-readable answer with `--json`, so an agent needs no screen.
 */

/** The store of the configuration without its secrets. */
function redactStore(store: ReturnType<typeof loadConfig>["store"]): Record<string, unknown> {
  return {
    ...store,
    ...(store.password ? { [PASSWORD_KEY]: "[redacted]" } : {}),
    ...(store.api_token ? { api_token: "[redacted]" } : {}),
  }
}

/**
 * Where the store of the configuration keeps the records.
 *
 * The local backend names the file of the database, the remote backend the service, and
 * the CouchDB backend the database.
 */
function storeLocation(cfg: ReturnType<typeof loadConfig>): string {
  if (cfg.store.backend === "local") return cfg.store.local_path ?? "unset"
  if (cfg.store.backend === "remote") return cfg.store.remote_url ?? "unset"
  return cfg.store.url
}

/** The `rattorney config show` subcommand. */
function runConfigShow(env: NodeJS.ProcessEnv, json: boolean): number {
  let cfg
  let features
  try {
    cfg = loadConfig(env)
    features = loadFeatures(env)
  } catch (err) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the configuration could not be loaded.",
        cause: err instanceof Error ? err.message : String(err),
      }),
      CLI_REFUSED,
    )
    return 1
  }
  const payload = {
    configPath: configPath(env),
    store: redactStore(cfg.store),
    features,
    ...(cfg.commit_format ? { commit_format: cfg.commit_format } : {}),
  }
  if (json) {
    printResult(JSON.stringify(payload, null, 2))
    return 0
  }
  const lines = [
    `Config: ${payload.configPath}`,
    `Store:  ${cfg.store.backend} (${storeLocation(cfg)})`,
    "Features:",
    ...Object.keys(features).map((key) => `  ${key}: ${features[key as keyof typeof features]}`),
  ]
  printResult(lines.join("\n"))
  return 0
}

/** The `rattorney config set` subcommand: the feature toggles or one value of the store. */
function runConfigSet(
  positional: readonly string[],
  env: NodeJS.ProcessEnv,
  flags: Record<string, string | boolean>,
  json: boolean,
): number {
  if (positional.length > 0) {
    if (positional.length !== 2) {
      reportRefusal(
        usageRefusal(
          "config set",
          "rattorney config set <store.key> <value>   (example: rattorney config set store.backend remote)",
        ),
        CLI_REFUSED,
      )
      return 2
    }
    return runConfigSetValue(positional[0], positional[1], env, json)
  }
  return runConfigSetFeatures(flags, env, json)
}

/** Write one value of the store into `config.json`. */
function runConfigSetValue(
  name: string,
  raw: string,
  env: NodeJS.ProcessEnv,
  json: boolean,
): number {
  const key = name.startsWith("store.") ? name.slice("store.".length) : name
  const spec = storeValueSpec(key)
  if (!spec) {
    const nearest = nearestStoreKey(key)
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: "${name}" is not a key of the store.`,
        cause: `The store holds: ${STORE_VALUE_KEYS.join(", ")}.`,
        ...(nearest ? { nearest: `The nearest key is "store.${nearest}".` } : {}),
        wayOut: "  rattorney config set store.<key> <value>",
      }),
      CLI_REFUSED,
    )
    return 2
  }
  const parsed = parseStoreValue(spec, raw)
  if (!parsed.ok) {
    reportRefusal(
      refusalMessage({
        verdict: `REFUSED: the value of "${name}" was rejected.`,
        cause: parsed.error,
        wayOut: `  rattorney config set ${name} <value>`,
      }),
      CLI_REFUSED,
    )
    return 2
  }
  try {
    const cfg = loadConfig(env)
    const nextStore = { ...cfg.store, [spec.key]: parsed.value }
    const savedPath = saveConfig({ ...cfg, store: nextStore }, env)
    if (json) {
      printResult(
        JSON.stringify({ configPath: savedPath, store: redactStore(nextStore) }, null, 2),
      )
      return 0
    }
    printResult(`Updated ${savedPath}: store.${spec.key} = ${String(parsed.value)}`)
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

/** The `rattorney config migrate` subcommand: the legacy TOML configurations to JSON. */
function runConfigMigrate(
  positional: readonly string[],
  env: NodeJS.ProcessEnv,
  flags: Record<string, string | boolean>,
  json: boolean,
): number {
  const apply = boolFlag(flags, "apply")
  const repoFlag = strFlag(flags, "repo")
  const entries = [...userMigrationEntries(env)]
  if (repoFlag) {
    entries.push(...repoMigrationEntries(resolve(repoFlag)))
  }
  if (positional.length > 0) {
    reportRefusal(
      usageRefusal("config migrate", "rattorney config migrate [--apply] [--repo <dir>] [--json]"),
      CLI_REFUSED,
    )
    return 2
  }

  const results = migrateConfigs(entries, apply)
  const failed = results.filter((result) => result.outcome === "failed")
  const payload = {
    apply,
    ...(repoFlag ? { repo: resolve(repoFlag) } : {}),
    results: results.map((result) => ({
      what: result.what,
      legacy: result.legacy,
      json: result.json,
      outcome: result.outcome,
      ...(result.detail ? { detail: result.detail } : {}),
    })),
  }
  if (json) {
    printResult(JSON.stringify(payload, null, 2))
  } else {
    const lines = results.map(
      (result) => `  ${result.outcome}: ${result.legacy} -> ${result.json}${result.detail ? ` (${result.detail})` : ""}`,
    )
    printResult(
      [
        apply ? "Migrated the legacy configurations:" : "Dry run - the migration would write:",
        ...lines,
      ].join("\n"),
    )
  }
  if (failed.length > 0) {
    reportRefusal(
      refusalMessage({
        verdict: "REFUSED: the migration could not write every configuration.",
        cause: failed.map((result) => `${result.legacy}: ${result.detail ?? "unknown error"}`).join("\n"),
      }),
      CLI_REFUSED,
    )
    return 1
  }
  return 0
}

/** Run the `rattorney config` command group. */
export function runConfigCommand(
  sub: string | undefined,
  rest: string[],
  env: NodeJS.ProcessEnv = process.env,
): number {
  const { json: asked, argv } = splitJsonFlag(rest)
  const { flags, positional } = parseArgs(argv)
  // The older name of the switch keeps working: the configuration answered as JSON before.
  const json = asked || boolFlag(flags, "as-json")
  if (sub === undefined) {
    reportRefusal(
      usageRefusal("config", "rattorney config <show|set|feature|migrate> [options]"),
      CLI_REFUSED,
    )
    return 2
  }

  if (sub === "show") return runConfigShow(env, json)
  if (sub === "set" || sub === "feature") {
    const code = sub === "set" ? runConfigSet(positional, env, flags, json) : runConfigFeature(positional, env, json)
    // The skills say what the configuration allows, so a change of it is followed by them.
    if (code === 0) followConfigChangeWithSkills(env)
    return code
  }
  if (sub === "migrate") return runConfigMigrate(positional, env, flags, json)

  reportRefusal(
    usageRefusal("config", "rattorney config <show|set|feature|migrate> [options]"),
    CLI_REFUSED,
  )
  return 2
}
