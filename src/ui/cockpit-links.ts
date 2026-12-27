import {
  cmoniqToolsPath,
  createCmoniqUiDiscoveryCache,
  readCmoniqUiUrls,
  setCmoniqToolUi,
  validateToolUiUrl,
  type CmoniqAvailableUisResult,
} from "@cmoniq/cmoniq-config"

/** Tool key of rattorney in `~/.config/cmoniq/cmoniq-tools.json`. */
export const RATTORNEY_TOOL_KEY = "rattorney"

/** Display label registered for rattorney's UI in `cmoniq-tools.json`. */
export const RATTORNEY_UI_LABEL = "Rattorney"

/** Health route registered for rattorney's UI in `cmoniq-tools.json`. */
export const RATTORNEY_UI_HEALTH_PATH = "/healthz"

/** Discovered base URLs of sibling Cmoniq cockpits (data-driven, normalized without trailing slash). */
export type SiblingCockpits = Readonly<Record<string, string | undefined>>

function normalizeOptionalUrl(raw: string | undefined, label: string): string | undefined {
  if (!raw || !raw.trim()) return undefined
  try {
    return validateToolUiUrl(raw, label)
  } catch {
    return undefined
  }
}

/**
 * Resolve sibling cockpit base URLs from `~/.config/cmoniq/cmoniq-tools.json` with
 * optional explicit overrides (used by CLI flags and deterministic tests).
 *
 * Strictly data-driven (excludes `"rattorney"` itself and hardcodes zero sibling tool names),
 * returning `{}` cleanly when no registry exists so standalone installations never show broken links.
 */
export function resolveSiblingCockpits(
  overrides: SiblingCockpits = {},
  env: NodeJS.ProcessEnv = process.env,
): SiblingCockpits {
  let registered: Readonly<Record<string, string>> = {}
  try {
    registered = readCmoniqUiUrls(cmoniqToolsPath(env))
  } catch {
    registered = {}
  }

  const merged: Record<string, string> = {}
  for (const [tool, url] of Object.entries(registered)) {
    if (tool === RATTORNEY_TOOL_KEY) continue
    merged[tool] = url
  }
  for (const [tool, raw] of Object.entries(overrides)) {
    if (tool === RATTORNEY_TOOL_KEY) continue
    const normalized = normalizeOptionalUrl(raw, `${tool} override`)
    if (normalized) merged[tool] = normalized
  }
  return merged
}

/**
 * Create a short-TTL live discovery cache probing sibling cockpits declared in `cmoniq-tools.json`.
 */
export function createRattorneyCockpitDiscovery(
  overrides: SiblingCockpits = {},
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): { discover(force?: boolean): Promise<CmoniqAvailableUisResult>; invalidate(): void } {
  return createCmoniqUiDiscoveryCache({
    excludeTool: RATTORNEY_TOOL_KEY,
    overrides,
    env,
    ...(fetchImpl ? { fetchImpl } : {}),
  })
}

/**
 * Register or update `tools.rattorney.{uiUrl,uiLabel,uiHealthPath}` in `cmoniq-tools.json`
 * without disturbing any other registered tool.
 */
export function registerRattorneyUiUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
): { readonly path: string; readonly uiUrl: string } {
  const validated = validateToolUiUrl(url, "rattorney uiUrl")
  if (!validated) {
    throw new Error(`REFUSED: invalid rattorney uiUrl "${url}".`)
  }
  const path = cmoniqToolsPath(env)
  setCmoniqToolUi(path, RATTORNEY_TOOL_KEY, {
    uiUrl: validated,
    uiLabel: RATTORNEY_UI_LABEL,
    uiHealthPath: RATTORNEY_UI_HEALTH_PATH,
    package: "@cmoniq/cmoniq-rattorney",
  })
  return { path, uiUrl: validated }
}
