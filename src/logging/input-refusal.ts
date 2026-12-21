import { getLogger } from "./logger.js"
import { INPUT_REFUSED } from "./events.js"
import type { InputViolation } from "../core/input-patterns.js"

/**
 * Report the values that a call was refused for.
 *
 * One event per refused value: the archive names the field that breaks the rule and the
 * rule itself, so that a reader of the archive sees which rule stopped the call.
 */
export function reportInputRefusals(violations: readonly InputViolation[]): void {
  for (const violation of violations) {
    getLogger().error(`Input refused: ${violation.field}: ${violation.value}`, {
      event: INPUT_REFUSED,
      field: violation.field,
      rule: violation.rule,
    })
  }
}
