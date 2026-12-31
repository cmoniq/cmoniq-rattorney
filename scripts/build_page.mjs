#!/usr/bin/env node
/**
 * Build rattorney's read-only task overview web UI page into `dist/page/`.
 *
 * Copies the design-system stylesheets from `design-system/` of this package, so a build
 * outside the workspace gives the same page; `lib/test_shared_styles_of_tools.mjs` keeps them
 * equal to the originals. The brand mark comes from the monorepo when present, and from
 * `assets/` in a standalone build.
 *
 * Usage: `node scripts/build_page.mjs`
 */
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs"
import { basename, join } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const PACKAGE = fileURLToPath(new URL("..", import.meta.url))
const SOURCE = join(PACKAGE, "page")
const TARGET = join(PACKAGE, "dist", "page")
const DESIGN = join(PACKAGE, "..", "..", "05_documentation", "00_site", "static")
const STYLESHEETS = join(PACKAGE, "design-system")
const FONT_SOURCE = join(PACKAGE, "..", "converseal", "page")

const DESIGN_STYLESHEETS = ["tokens.css", "core.css", "components.css", "quotapus.css"]
const SIBLING_BRAND_SLUGS = [
  "benchhound",
  "converseal",
  "rattorney",
  "reqcoon",
  "rizzstructions",
  "tracehound",
  "tracehound-pro",
  "wotter",
]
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

/** What `tsc` writes beside the `.js` file of a page module that a test imports. */
const COMPILER_BY_PRODUCTS = [".d.ts", ".js.map"]

const files = new Map()
const byProducts = new Set()
for (const name of readdirSync(SOURCE)) {
  const fullPath = join(SOURCE, name)
  if (name.endsWith(".ts")) {
    files.set(name.replace(/\.ts$/, ".js"), compilePageModule(fullPath))
    for (const suffix of COMPILER_BY_PRODUCTS) byProducts.add(name.replace(/\.ts$/, suffix))
  } else files.set(name, readFileSync(fullPath))
}

for (const name of DESIGN_STYLESHEETS) files.set(name, readFileSync(join(STYLESHEETS, name)))

const boxedIcon = join(DESIGN, "img", "brand-marks", "boxed", "rattorney.svg")
const fallbackIcon = join(PACKAGE, "assets", "icon.svg")
if (existsSync(boxedIcon)) {
  files.set("icon.svg", readFileSync(boxedIcon))
} else if (existsSync(fallbackIcon)) {
  files.set("icon.svg", readFileSync(fallbackIcon))
}

for (const theme of ["dark", "light"]) {
  const canonicalLockup = join(DESIGN, "img", "brand-marks", "lockups", theme, "rattorney.svg")
  const fallbackLockup = join(STYLESHEETS, `lockup-${theme}.svg`)
  if (existsSync(canonicalLockup)) {
    files.set(`lockup-${theme}.svg`, readFileSync(canonicalLockup))
  } else if (existsSync(fallbackLockup)) {
    files.set(`lockup-${theme}.svg`, readFileSync(fallbackLockup))
  }
  for (const slug of SIBLING_BRAND_SLUGS) {
    const siblingLockup = join(DESIGN, "img", "brand-marks", "lockups", theme, `${slug}.svg`)
    const fallbackSiblingLockup = join(STYLESHEETS, "brands", `lockup-${slug}-${theme}.svg`)
    if (existsSync(siblingLockup)) {
      files.set(`brand-lockup-${slug}-${theme}.svg`, readFileSync(siblingLockup))
    } else if (existsSync(fallbackSiblingLockup)) {
      files.set(`brand-lockup-${slug}-${theme}.svg`, readFileSync(fallbackSiblingLockup))
    }
  }
}

const boxedQuotapusIcon = join(DESIGN, "img", "brand-marks", "boxed", "quotapus.svg")
const fallbackQuotapusIcon = join(PACKAGE, "..", "quotapus", "assets", "icon.svg")
if (existsSync(boxedQuotapusIcon)) {
  files.set("quotapus.svg", readFileSync(boxedQuotapusIcon))
} else if (existsSync(fallbackQuotapusIcon)) {
  files.set("quotapus.svg", readFileSync(fallbackQuotapusIcon))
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

// The workspace build prunes these files; a build with plain `tsc` leaves them here.
for (const name of byProducts) rmSync(join(TARGET, name), { force: true })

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
