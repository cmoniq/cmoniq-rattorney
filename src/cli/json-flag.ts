/**
 * The `--json` switch of the commands that print a machine-readable answer.
 *
 * The tool has a flag of its own that takes a value and bears the same name (the reading of a
 * request carries its json), so the commands that print an answer read the switch themselves:
 * a `--json` of these commands is a switch, never a value.
 */

/** The switch and the arguments without it. */
export interface JsonFlag {
  /** Whether the caller asked for the machine-readable answer. */
  readonly json: boolean
  /** The arguments of the command without the switch. */
  readonly argv: readonly string[]
}

/**
 * Take the `--json` switch out of the arguments.
 *
 * The switch is written `--json` or `--json=true`; `--json=false` asks for the text answer.
 */
export function splitJsonFlag(argv: readonly string[]): JsonFlag {
  const rest: string[] = []
  let json = false
  for (const arg of argv) {
    if (arg === "--json") {
      json = true
      continue
    }
    if (arg.startsWith("--json=")) {
      json = arg.slice("--json=".length) !== "false"
      continue
    }
    rest.push(arg)
  }
  return { json, argv: rest }
}
