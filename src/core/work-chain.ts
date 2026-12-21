import { checkChain, describeViolation } from "./input-patterns.js"
import type { WorkOutcome } from "./work-outcome.js"

/**
 * The refusal of a chain that breaks the rule of the input specification.
 *
 * The rule of the chain lives in `input-patterns.ts` and is the same one the schemas of the
 * tools carry, so a chain that the schema accepts is a chain the engine accepts.
 *
 * The subject names what the chain was to be: the reader of a refusal has to know whether
 * the chain was refused in the creation of a task or in its change.
 */
export function chainRefusal<T>(
  chain: string | undefined,
  subject: string,
): WorkOutcome<T> | undefined {
  if (chain === undefined) return undefined
  const violation = checkChain(chain)
  if (!violation) return undefined
  return {
    ok: false,
    reason: "invalid-target",
    detail: `${subject}: ${describeViolation(violation)}`,
    violations: [violation],
  }
}
