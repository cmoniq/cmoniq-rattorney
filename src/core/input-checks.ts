import { checkTitle, type InputViolation } from "./input-patterns.js"
import type { RequirementProjects } from "./requirement-projects.js"
import { normalizeRequirementRefs } from "./requirement-refs.js"
import type { ReadingRequestInput } from "./engine-inputs.js"

/**
 * The check of the values of one request.
 *
 * The rules live in `input-patterns.ts` and the shape of a requirement reference in
 * `requirement-refs.ts`, so that the schemas of the tools and this check refuse the same
 * values. Every broken value of a request is named, not only the first one: an agent that
 * fixes one value at a time pays a turn for every value.
 */
export function checkRequestInputs(
  request: ReadingRequestInput,
  index: number,
  projects?: RequirementProjects,
): InputViolation[] {
  const violations: InputViolation[] = []
  if (typeof request.title === "string") {
    const title = checkTitle(request.title)
    if (title) violations.push({ ...title, field: `requests[${index}].title` })
  }
  if (request.requirements !== undefined) {
    const refs = normalizeRequirementRefs(request.requirements, projects)
    if (!refs.ok) {
      violations.push(...refs.violations.map((violation) => ({
        ...violation,
        field: violation.field.replace("requests[]", `requests[${index}]`),
      })))
    }
  }
  return violations
}

/**
 * The check of the values of a whole reading.
 *
 * The reading is refused as a whole: every broken value of the call is named at once, so
 * that an agent fixes the call in one turn instead of one value per turn.
 */
export function checkReadingInputs(
  requests: readonly ReadingRequestInput[],
  projects?: RequirementProjects,
): InputViolation[] {
  const violations: InputViolation[] = []
  for (const [index, request] of requests.entries()) {
    violations.push(...checkRequestInputs(request, index, projects))
  }
  return violations
}
