/**
 * The levels of the command line.
 *
 * A level is a word of the path of the command line: the tool itself, a command, a
 * subcommand. Every level knows its own words and its own flags, so that the usage of a
 * level can be printed and an unknown word can be refused with the words of that level.
 */

/** One level of the command line. */
export interface LevelNode {
  /** The word that names the level. */
  readonly name: string
  /** What the level does, in one line. */
  readonly summary: string
  /** The synopsis of the level, without the path that leads to it. */
  readonly usage: string
  /** The flags of the level. */
  readonly flags: readonly string[]
  /** The levels below this one. */
  readonly children: readonly LevelNode[]
  /** Optional usage examples printed under `Examples:`. */
  readonly examples?: readonly string[]
}

/**
 * Build a level of the command line.
 *
 * The tree of the levels is written as data: the words of the tool live in one place, so
 * that the usage of a level and the refusal of an unknown word speak about the same words.
 */
export function levelOf(
  name: string,
  summary: string,
  usage: string,
  flags: readonly string[] = [],
  children: readonly LevelNode[] = [],
  examples?: readonly string[],
): LevelNode {
  return { name, summary, usage, flags, children, ...(examples?.length ? { examples } : {}) }
}

/** One word of the command line. */
export interface CliToken {
  /** The word as it was written. */
  readonly text: string
  /** What the word is in the command line. */
  readonly kind: "flag" | "value" | "word"
}

/**
 * Whether a word of the command line is a flag.
 *
 * A word that starts with three dashes is the front matter of a Markdown document, not the
 * name of a flag: the body of a memory starts with it, and the group of the memories reads
 * that body before the arguments are parsed.
 */
function isFlagWord(word: string): boolean {
  return word.startsWith("-") && word.length > 1 && !word.startsWith("---")
}

/**
 * The words of a command line, told apart.
 *
 * The value of a flag belongs to the flag: a flag that takes a value swallows the word
 * that follows it, so that the value is never mistaken for a command. The words after
 * `--` belong to nobody: they are the paths of a commit, never the words of a level.
 */
export function tokenize(argv: readonly string[], valueFlags: readonly string[]): CliToken[] {
  const tokens: CliToken[] = []
  for (let index = 0; index < argv.length; index += 1) {
    const word = argv[index]!
    if (word === "--") {
      // The words after `--` are values: a path of a commit is never a command.
      for (const rest of argv.slice(index + 1)) tokens.push({ text: rest, kind: "value" })
      break
    }
    if (word.startsWith("--") && word.includes("=")) {
      // `--flag=value` is the same as `--flag value`.
      tokens.push({ text: word.slice(0, word.indexOf("=")), kind: "flag" })
      tokens.push({ text: word.slice(word.indexOf("=") + 1), kind: "value" })
      continue
    }
    if (word.startsWith("--") && !word.startsWith("---")) {
      tokens.push({ text: word, kind: "flag" })
      const value = argv[index + 1]
      if (valueFlags.includes(word) && value !== undefined && !isFlagWord(value)) {
        tokens.push({ text: value, kind: "value" })
        index += 1
      }
      continue
    }
    if (isFlagWord(word)) {
      tokens.push({ text: word, kind: "flag" })
      continue
    }
    tokens.push({ text: word, kind: "word" })
  }
  return tokens
}

/** The level the words of a command line address. */
export interface ResolvedLevel {
  /** The words that led to the level. */
  readonly path: readonly string[]
  /** The level itself. */
  readonly level: LevelNode
  /** The word of the command line that the level does not know. */
  readonly unknownCommand?: string
}

/**
 * The level the words of a command line address.
 *
 * The words of the command line are the words that are no flag and no value of a flag. A
 * level without words below it takes values, so the first word that names no level ends
 * the path there; a level with words below it refuses the word it does not know.
 */
export function resolveLevel(root: LevelNode, tokens: readonly CliToken[]): ResolvedLevel {
  const path: string[] = []
  let current: LevelNode = root
  for (const token of tokens) {
    if (token.kind !== "word") continue
    const child: LevelNode | undefined = current.children.find((entry) => entry.name === token.text)
    if (!child) {
      if (current.children.length === 0) break
      return { path, level: current, unknownCommand: token.text }
    }
    path.push(token.text)
    current = child
  }
  return { path, level: current }
}

/**
 * The usage of a level.
 *
 * The usage of the tool is the text it ships; the usage of a level below it names the
 * path, the words below it and the flags it takes.
 */
export function levelUsage(tool: string, path: readonly string[], level: LevelNode): string {
  if (path.length === 0) return level.usage
  const lines = ["Usage:", `  ${tool} ${path.join(" ")} ${level.usage}`.trimEnd()]
  if (level.children.length > 0) {
    lines.push("", "Commands:")
    for (const child of level.children) {
      lines.push(`  ${child.name} — ${child.summary}`)
    }
  }
  if (level.flags.length > 0) {
    lines.push("", "Flags:")
    for (const flag of level.flags) {
      lines.push(`  ${flag}`)
    }
  }
  if (level.examples && level.examples.length > 0) {
    lines.push("", "Examples:")
    for (const example of level.examples) {
      lines.push(`  ${example}`)
    }
  }
  return lines.join("\n")
}

/** Maximum Levenshtein distance considered a typo suggestion for an unknown word. */
const MAX_SUGGESTION_DISTANCE = 2

/** Explicit hints for recurring semantic CLI mis-guesses observed in sessions. */
const UNKNOWN_WORD_HINTS: Readonly<Record<string, string>> = {
  "command:rattorney:focus":
    "session focus is managed through the `focus_work` MCP tool (or the `focus` field of `read_request`).",
  "command:rattorney request:list":
    "use `rattorney request open` for open requests, or `rattorney request session --session <id>` for a session's messages.",
  "command:rattorney request:validate": "did you mean `rattorney request validation`?",
  "command:rattorney request:focus":
    "session focus is managed through the `focus_work` MCP tool (or the `focus` field of `read_request`).",
  "flag:rattorney commit check-ledger:--commit": "did you mean `--sha`?",
  "flag:rattorney commit ledger-entry:--commit": "did you mean `--sha`?",
  "flag:rattorney commit attest:--commit": "did you mean `--sha`?",
}

/** Standard Levenshtein distance between two short CLI tokens. */
function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, j) => j)
  for (let i = 1; i <= a.length; i += 1) {
    let diag = prev[0]!
    prev[0] = i
    for (let j = 1; j <= b.length; j += 1) {
      const saved = prev[j]!
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1))
      diag = saved
    }
  }
  return prev[b.length]!
}

/** Nearest candidate within `MAX_SUGGESTION_DISTANCE` edits (or clear prefix match). */
function nearestCandidate(word: string, candidates: readonly string[]): string | undefined {
  let best: string | undefined
  let bestDist = MAX_SUGGESTION_DISTANCE + 1
  for (const candidate of candidates) {
    if (candidate.startsWith(word) && word.length >= 3) return candidate
    const dist = editDistance(word, candidate)
    if (dist < bestDist) {
      bestDist = dist
      best = candidate
    }
  }
  return bestDist <= MAX_SUGGESTION_DISTANCE ? best : undefined
}

/**
 * The refusal of an unknown word.
 *
 * The refusal names the word that is not known and lists every word and every flag of
 * the level, so that the developer sees what the level takes.
 */
export function unknownWordRefusal(
  tool: string,
  path: readonly string[],
  level: LevelNode,
  word: string,
  kind: "command" | "flag",
): string {
  const levelPath = `${tool}${path.length > 0 ? ` ${path.join(" ")}` : ""}`
  const lines = [
    kind === "command" ? `unknown command: ${word}` : `unknown flag: ${word}`,
    `at the level: ${levelPath}`,
  ]
  const commands = level.children.map((child) => child.name)
  if (commands.length > 0) lines.push(`commands of this level: ${commands.join(", ")}`)
  if (level.flags.length > 0) lines.push(`flags of this level: ${level.flags.join(", ")}`)
  const explicitHint = UNKNOWN_WORD_HINTS[`${kind}:${levelPath}:${word}`]
  if (explicitHint) {
    lines.push(`hint: ${explicitHint}`)
  } else {
    const candidates = kind === "command" ? commands : level.flags
    const suggestion = nearestCandidate(word, candidates)
    if (suggestion) {
      const display = kind === "command" ? `${levelPath} ${suggestion}` : suggestion
      lines.push(`hint: did you mean \`${display}\`?`)
    }
  }
  return lines.join("\n")
}

/**
 * The first flag of the command line that the level does not know.
 *
 * The value of a flag is not a flag: the tokenizer tells the two apart.
 */
export function unknownFlagOf(level: LevelNode, tokens: readonly CliToken[]): string | undefined {
  for (const token of tokens) {
    if (token.kind !== "flag") continue
    if (token.text === "--help" || token.text === "-h") continue
    if (!level.flags.includes(token.text)) return token.text
  }
  return undefined
}

/**
 * Tells whether the command line asks for the usage of the level.
 *
 * The options `--help` and `-h` ask for it at every level.
 */
export function asksForUsage(tokens: readonly CliToken[]): boolean {
  return tokens.some((token) => token.kind === "flag" && (token.text === "--help" || token.text === "-h"))
}
