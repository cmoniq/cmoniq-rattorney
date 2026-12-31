import { execFile } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { promisify } from "node:util"
import { prepareCommandInvocation } from "@cmoniq/cmoniq-config"
import { connectTo } from "@cmoniq/cmoniq-logging"
import { IDE_SPECS, type LaunchIdeId } from "./launch-args.js"
import type { UiLaunchConfig } from "./launch-cwd.js"

const execFileAsync = promisify(execFile)
const MODEL_DISCOVERY_TIMEOUT_MS = 4_000
const MAX_MODELS_PER_IDE = 40

export interface LaunchModelOption {
  readonly id: string
  readonly label: string
  readonly source: "cli" | "quotapus" | "config" | "default"
  readonly subscription?: string
}

const SUBSCRIPTION_TO_IDE: Readonly<Record<string, LaunchIdeId>> = {
  minimax: "opencode",
  claude: "claude-code",
  anthropic: "claude-code",
  google: "antigravity",
  gemini: "antigravity",
  openai: "codex",
  codex: "codex",
}

const DEFAULT_CLAUDE_MODELS: readonly LaunchModelOption[] = [
  { id: "sonnet", label: "Claude Sonnet (latest)", source: "default", subscription: "claude" },
  { id: "opus", label: "Claude Opus (latest)", source: "default", subscription: "claude" },
  { id: "haiku", label: "Claude Haiku (latest)", source: "default", subscription: "claude" },
]

const DEFAULT_CODEX_MODELS: readonly LaunchModelOption[] = [
  { id: "gpt-5.4", label: "GPT-5.4", source: "default", subscription: "openai" },
  { id: "o3", label: "o3", source: "default", subscription: "openai" },
]

/** Map a quotapus subscription id to its primary agentic IDE id. */
export function ideForSubscription(subscription: string): LaunchIdeId | undefined {
  return SUBSCRIPTION_TO_IDE[subscription.trim().toLowerCase()]
}

/** Infer which subscription provider backs a model identifier. */
export function inferModelSubscription(ide: LaunchIdeId, modelId: string): string {
  const lower = modelId.toLowerCase()
  if (lower.includes("claude") || lower.includes("anthropic")) return "claude"
  if (lower.includes("gemini") || lower.includes("google")) return "google"
  if (lower.includes("minimax")) return "minimax"
  if (lower.includes("gpt") || lower.includes("openai") || lower.includes("codex") || /^o[134]/.test(lower)) {
    return "openai"
  }
  return IDE_SPECS.find((s) => s.id === ide)?.subscriptionId ?? ide
}

function parseAgyModelsOutput(stdout: string): LaunchModelOption[] {
  const models: LaunchModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.includes("\t")) continue
    const [id, ...labelParts] = line.split("\t")
    const cleanId = id?.trim()
    const cleanLabel = labelParts.join(" ").trim()
    if (!cleanId || cleanId.includes(" ")) continue
    models.push({
      id: cleanId,
      label: cleanLabel || cleanId,
      source: "cli",
      subscription: inferModelSubscription("antigravity", cleanId),
    })
  }
  return models.slice(0, MAX_MODELS_PER_IDE)
}

function parseOpencodeModelsOutput(stdout: string): LaunchModelOption[] {
  const prioritized: LaunchModelOption[] = []
  const secondary: LaunchModelOption[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || !line.includes("/") || /\s/.test(line)) continue
    const entry: LaunchModelOption = {
      id: line,
      label: line,
      source: "cli",
      subscription: inferModelSubscription("opencode", line),
    }
    if (line.startsWith("minimax-coding-plan/") || line.startsWith("openrouter/") || line.startsWith("opencode/")) {
      prioritized.push(entry)
    } else {
      secondary.push(entry)
    }
  }
  return [...prioritized, ...secondary].slice(0, MAX_MODELS_PER_IDE)
}

function readCodexConfiguredModel(env: NodeJS.ProcessEnv): string | undefined {
  const home = env.HOME?.trim() || homedir()
  const configFile = join(home, ".codex", "config.toml")
  if (!existsSync(configFile)) return undefined
  try {
    const raw = readFileSync(configFile, "utf8")
    const match = /^\s*model\s*=\s*"([^"]+)"/m.exec(raw)
    return match?.[1]?.trim() || undefined
  } catch {
    return undefined
  }
}

/** Discover available models from a local IDE CLI binary or config defaults without throwing. */
export async function defaultDiscoverCliModels(
  ide: LaunchIdeId,
  binary: string,
  env: NodeJS.ProcessEnv,
): Promise<readonly LaunchModelOption[]> {
  if (ide === "claude-code") return DEFAULT_CLAUDE_MODELS
  if (ide === "codex") {
    const configured = readCodexConfiguredModel(env)
    const list: LaunchModelOption[] = configured
      ? [{ id: configured, label: `${configured} (configured)`, source: "config", subscription: "openai" }]
      : []
    for (const entry of DEFAULT_CODEX_MODELS) {
      if (!list.some((item) => item.id === entry.id)) list.push(entry)
    }
    return list
  }
  try {
    const prepared = prepareCommandInvocation(binary, ["models"], { env })
    connectTo("agents", "cli")
    const { stdout } = await execFileAsync(prepared.command, prepared.args, {
      env,
      timeout: MODEL_DISCOVERY_TIMEOUT_MS,
      maxBuffer: 512 * 1024,
      windowsVerbatimArguments: prepared.windowsVerbatimArguments,
      windowsHide: prepared.windowsHide,
    })
    return ide === "antigravity" ? parseAgyModelsOutput(stdout) : parseOpencodeModelsOutput(stdout)
  } catch {
    return []
  }
}

/** Merge user-configured, CLI-discovered, and quotapus-served models in deterministic priority order. */
export function mergeLaunchModels(
  ide: LaunchIdeId,
  config: UiLaunchConfig,
  cliModels: readonly LaunchModelOption[],
  servedModels: readonly string[],
): LaunchModelOption[] {
  const out: LaunchModelOption[] = []
  const seen = new Set<string>()
  const push = (entry: LaunchModelOption): void => {
    if (!entry.id || seen.has(entry.id)) return
    seen.add(entry.id)
    out.push(entry)
  }

  for (const id of config.ides?.[ide]?.models ?? []) {
    push({ id, label: id, source: "config", subscription: inferModelSubscription(ide, id) })
  }
  for (const entry of cliModels) push(entry)
  if (ide === "opencode") {
    for (const model of servedModels) {
      if (!seen.has(model) && !out.some((item) => item.id.toLowerCase().endsWith(`/${model.toLowerCase()}`))) {
        push({
          id: model,
          label: `${model} (quotapus)`,
          source: "quotapus",
          subscription: inferModelSubscription(ide, model),
        })
      }
    }
  }
  return out.slice(0, MAX_MODELS_PER_IDE)
}

/** Pick the strongest suggested model for an IDE given a recommended subscription and quotapus served list. */
export function pickSuggestedModel(
  subscription: string,
  models: readonly LaunchModelOption[],
  servedModels: readonly string[],
): string | undefined {
  const sub = subscription.toLowerCase()
  for (const served of servedModels) {
    const needle = served.toLowerCase()
    const match = models.find((m) => m.id.toLowerCase() === needle || m.id.toLowerCase().endsWith(`/${needle}`))
    if (match) return match.id
  }
  const bySub = models.find((m) => m.subscription?.toLowerCase() === sub)
  if (bySub) return bySub.id
  return models[0]?.id
}
