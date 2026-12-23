/**
 * Normalize Windows WSL UNC and drive-letter paths to POSIX paths.
 *
 * When a Windows IDE (such as Antigravity running PowerShell) invokes a hook running inside
 * WSL/Linux, shell arguments and tool paths arrive as Windows UNC WSL paths
 * (`\\wsl.localhost\Ubuntu\home\...`, `\\wsl$\Ubuntu\home\...`) or drive paths
 * (`C:\Users\...`). POSIX `node:path.resolve` treats those strings as relative paths under
 * the current checkout, causing the primary-checkout guard to misclassify worktree and
 * external-repo commands.
 */

import { isAbsolute, resolve } from "node:path"

/** Matches `\\wsl.localhost\<distro>\...`, `\\wsl$\<distro>\...`, `//wsl.localhost/...`, or `\wsl.localhost\...` (after double-quote unescaping). */
const WSL_UNC_PATH = /^(?:\\\\|\/\/|\\)(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/i

/** Matches Windows drive-letter paths such as `C:\Users\...` or `C:/Users/...`. */
const WINDOWS_DRIVE_PATH = /^([A-Za-z]):[\\/](.*)$/

/**
 * Convert a Windows WSL UNC or drive-letter path into its POSIX equivalent.
 * Non-Windows paths are returned unchanged.
 */
export function normalizeWindowsPath(rawPath: string): string {
  const wslMatch = WSL_UNC_PATH.exec(rawPath)
  if (wslMatch) {
    const rest = (wslMatch[2] ?? "").replace(/\\/g, "/").replace(/^\/+/, "")
    return rest ? `/${rest}` : "/"
  }
  const driveMatch = WINDOWS_DRIVE_PATH.exec(rawPath)
  if (driveMatch) {
    const drive = driveMatch[1].toLowerCase()
    const rest = driveMatch[2].replace(/\\/g, "/").replace(/^\/+/, "")
    return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`
  }
  return rawPath
}

/** Resolve `target` against `base` after normalizing Windows WSL UNC and drive paths. */
export function resolveNormalizedPath(base: string, target: string): string {
  const normalizedBase = normalizeWindowsPath(base)
  const normalizedTarget = normalizeWindowsPath(target)
  return isAbsolute(normalizedTarget) ? resolve(normalizedTarget) : resolve(normalizedBase, normalizedTarget)
}
