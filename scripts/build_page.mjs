#!/usr/bin/env node
/**
 * Build rattorney's read-only task overview web UI page into `dist/page/`.
 *
 * Copies canonical Ligne Claire design-system stylesheets (`tokens.css`, `core.css`,
 * `components.css`) and approved brand mark from the monorepo when present, falling back
 * cleanly to package-local assets in standalone builds.
 *
 * Usage: `node scripts/build_page.mjs`
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const PACKAGE = fileURLToPath(new URL("..", import.meta.url))
const SOURCE = join(PACKAGE, "page")
const TARGET = join(PACKAGE, "dist", "page")
const DESIGN = join(PACKAGE, "..", "..", "05_documentation", "00_site", "static")
const FONT_SOURCE = join(PACKAGE, "..", "converseal", "page")

const DESIGN_STYLESHEETS = ["tokens.css", "core.css", "components.css"]
const OPTIONAL_FONTS = [
  "space-grotesk.woff2",
  "lexend.woff2",
  "plex-mono-500.woff2",
  "plex-mono-700.woff2",
  "fonts-license.txt",
]

const { config } = ts.readConfigFile(join(PACKAGE, "tsconfig.page.json"), (path) => readFileSync(path, "utf8"))
const { compilerOptions } = config

function compilePageModule(filePath) {
  const { outputText } = ts.transpileModule(readFileSync(filePath, "utf8"), {
    compilerOptions,
    fileName: basename(filePath),
  })
  return outputText
}

const files = new Map()
for (const name of readdirSync(SOURCE)) {
  const fullPath = join(SOURCE, name)
  if (name.endsWith(".ts")) files.set(name.replace(/\.ts$/, ".js"), compilePageModule(fullPath))
  else files.set(name, readFileSync(fullPath))
}

for (const name of DESIGN_STYLESHEETS) {
  const canonical = join(DESIGN, "design-system", name)
  if (existsSync(canonical)) {
    files.set(name, readFileSync(canonical))
  } else {
    files.set(name, Buffer.from(`/* ${name} unavailable outside workspace monorepo */\n`, "utf8"))
  }
}

const boxedIcon = join(DESIGN, "img", "brand-marks", "boxed", "rattorney.svg")
const fallbackIcon = join(PACKAGE, "assets", "icon.svg")
if (existsSync(boxedIcon)) {
  files.set("icon.svg", readFileSync(boxedIcon))
} else if (existsSync(fallbackIcon)) {
  files.set("icon.svg", readFileSync(fallbackIcon))
}

for (const fontFile of OPTIONAL_FONTS) {
  const fullPath = join(FONT_SOURCE, fontFile)
  if (existsSync(fullPath)) files.set(fontFile, readFileSync(fullPath))
}

mkdirSync(TARGET, { recursive: true })
for (const [name, content] of files) {
  const staged = join(TARGET, `.${name}.${process.pid}.tmp`)
  writeFileSync(staged, content)
  renameSync(staged, join(TARGET, name))
}

const leftovers = readdirSync(TARGET).filter((name) => !files.has(name) && !name.endsWith(".tmp"))
if (leftovers.length > 0) {
  process.stderr.write(
    `REFUSED: ${TARGET} contains stale files not produced by build_page.mjs: ${leftovers.join(", ")}.\n` +
      "  Way out: remove stale files in dist/page and rebuild.\n",
  )
  process.exitCode = 1
} else {
  process.stdout.write(`built ${files.size} page files in dist/page\n`)
}
