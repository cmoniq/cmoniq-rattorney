import { cmoniqToolsPath, readCmoniqUiUrls, validateToolUiUrl } from "@cmoniq/cmoniq-config"

/** Discovered base URLs of sibling Cmoniq cockpits (normalized without trailing slash). */
export interface SiblingCockpits {
  readonly reqcoon?: string
  readonly rizzstructions?: string
  readonly wotter?: string
}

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
 * Returns `{}` cleanly when no registry exists or when an entry is missing, so
 * standalone rattorney installations never show broken links.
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

  const reqcoon = normalizeOptionalUrl(overrides.reqcoon, "reqcoon override") ?? registered.reqcoon
  const rizzstructions =
    normalizeOptionalUrl(overrides.rizzstructions, "rizzstructions override") ?? registered.rizzstructions
  const wotter = normalizeOptionalUrl(overrides.wotter, "wotter override") ?? registered.wotter

  return {
    ...(reqcoon ? { reqcoon } : {}),
    ...(rizzstructions ? { rizzstructions } : {}),
    ...(wotter ? { wotter } : {}),
  }
}
