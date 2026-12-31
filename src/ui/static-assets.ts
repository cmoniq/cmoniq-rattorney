import { existsSync, readFileSync } from "node:fs"
import type { ServerResponse } from "node:http"
import { dirname, extname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadAssetIndex, MIME_BY_EXTENSION, SECURITY_HEADERS, sendBytes, sendJson } from "./http-helpers.js"
import { injectCsrfMeta } from "./launch-guard.js"

const MAX_DIST_SEARCH_LEVELS = 5

/** Locate the built `dist/page` directory relative to this module (works across `dist/src` and `dist/build-*`). */
export function resolveUiPageDir(override?: string): string {
  if (override) return override
  let cursor = dirname(fileURLToPath(import.meta.url))
  for (let level = 0; level <= MAX_DIST_SEARCH_LEVELS; level += 1) {
    const candidate = join(cursor, "page")
    if (existsSync(join(candidate, "index.html"))) return candidate
    const distCandidate = join(cursor, "dist", "page")
    if (existsSync(join(distCandidate, "index.html"))) return distCandidate
    const parent = dirname(cursor)
    if (parent === cursor) break
    cursor = parent
  }
  return join(dirname(fileURLToPath(import.meta.url)), "..", "..", "page")
}

/** Serve a static UI asset from `pageDir`, injecting the per-server CSRF meta tag into `index.html`. */
export function serveUiStaticAsset(
  res: ServerResponse,
  pathname: string,
  pageDir: string,
  csrfToken: string,
  headOnly: boolean,
): void {
  const assetName = pathname === "/" ? "index.html" : pathname === "/favicon.ico" ? "icon.svg" : pathname.slice(1)
  if (!assetName || assetName.includes("/") || assetName.includes("\\") || assetName.startsWith(".")) {
    sendJson(res, 404, { error: "not_found" }, headOnly)
    return
  }
  const assets = loadAssetIndex(pageDir)
  if (!assets.has(assetName)) {
    if (pathname === "/favicon.ico") {
      res.writeHead(204, SECURITY_HEADERS)
      res.end()
      return
    }
    sendJson(res, 404, { error: "not_found" }, headOnly)
    return
  }
  const contentType = MIME_BY_EXTENSION[extname(assetName).toLowerCase()] ?? "application/octet-stream"
  const rawAsset = readFileSync(join(pageDir, assetName))
  const body = assetName === "index.html" ? injectCsrfMeta(rawAsset.toString("utf8"), csrfToken) : rawAsset
  sendBytes(res, 200, contentType, body, headOnly)
}
