/**
 * Whether the code of a `python -c` or of a heredoc only reads.
 *
 * Agents read JSON this way all the time. The check knows a short list of modules and refuses
 * to judge everything else: an unknown name is an answer of "cannot tell", not of "harmless".
 */

const READING_MODULES = new Set([
  "base64", "collections", "csv", "datetime", "difflib", "functools", "glob", "hashlib", "itertools",
  "json", "math", "os", "re", "statistics", "string", "sys", "textwrap", "time",
])

/** The names that run code or reach what the check cannot follow. */
const OPAQUE_NAMES = /\b__\w+|\b(?:exec|eval|getattr|setattr|globals|locals|vars|breakpoint)\b|(?<!\.)\bcompile\b|\bsys\s*\.\s*(?:modules|path|meta_path)\b/

/** The parts of `os` that only read; `os` itself also deletes, moves and starts programs. */
const READING_OS = /\bos\s*\.\s*(?:path|environ|getcwd|listdir|stat|walk|scandir|sep|linesep|getpid)\b/g

const READ_MODE = /^\s*(?:mode\s*=\s*)?(["'])r[bt]?\1\s*$/
const READ_KEYWORD = /^\s*(?:encoding|errors|newline)\s*=/

/** Whether the code only reads files and writes nothing but its output. */
export function pythonOnlyReads(code: string): boolean {
  if (OPAQUE_NAMES.test(code)) return false
  if (!importsOnlyReadingModules(code)) return false
  // After the reading parts are taken out, `os` may only stand in its import.
  if (/\bos\b/.test(code.replace(READING_OS, "").replace(/\bimport\b[^\n;]*/g, ""))) return false
  if (/\bos\s*\.\s*environ\s*(?:\[[^\]]*\]\s*=[^=]|\.\s*(?:update|pop|clear|setdefault))/.test(code)) return false
  return opensOnlyToRead(code)
}

function importsOnlyReadingModules(code: string): boolean {
  for (const [, clause] of code.matchAll(/(?:^|[\n;:])\s*import\b([^\n;]*)/g)) {
    for (const item of clause.split(",")) {
      const [module, as] = item.trim().split(/\s+/)
      if (!READING_MODULES.has(module)) return false
      if (module === "os" && as !== undefined) return false
    }
  }
  for (const [, module] of code.matchAll(/(?:^|[\n;:])\s*from\s+(\S+)\s+import\b/g)) {
    if (!READING_MODULES.has(module) || module === "os") return false
  }
  // An import the two forms above did not see is one the check cannot judge.
  const seen = [...code.matchAll(/(?:^|[\n;:])\s*(?:import\b|from\s+\S+\s+import\b)/g)].length
  return seen === [...code.matchAll(/\bimport\b/g)].length
}

function opensOnlyToRead(code: string): boolean {
  for (const match of code.matchAll(/\bopen\b/g)) {
    const args = argumentsAt(code, match.index + match[0].length)
    if (args === undefined) return false
    if (!args.slice(1).every((arg) => READ_MODE.test(arg) || READ_KEYWORD.test(arg))) return false
    if (/^\s*\w+\s*=|^\s*\*/.test(args[0] ?? "")) return false
  }
  return true
}

/** The arguments of the call whose parenthesis opens at `start`; undefined when none opens there. */
function argumentsAt(code: string, start: number): string[] | undefined {
  if (code[start] !== "(") return undefined
  const args: string[] = []
  let depth = 0
  let quote = ""
  let current = ""
  for (let i = start + 1; i < code.length; i++) {
    const ch = code[i]
    if (quote) {
      if (ch === "\\") current += code[i++]
      else if (ch === quote) quote = ""
    } else if (ch === '"' || ch === "'") quote = ch
    else if (ch === "(" || ch === "[" || ch === "{") depth++
    else if (ch === ")" && depth === 0) return [...args, current]
    else if (ch === ")" || ch === "]" || ch === "}") depth--
    else if (ch === "," && depth === 0) {
      args.push(current)
      current = ""
      continue
    }
    current += code[i]
  }
  return undefined
}
