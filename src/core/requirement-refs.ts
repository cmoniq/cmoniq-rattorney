import type { RequirementRefs } from "./model.js"
import {
  REQUIREMENT_ID_RULE,
  checkRequirementId,
  trimAround,
  violationOf,
  type InputViolation,
} from "./input-patterns.js"
import type { RequirementProjects } from "./requirement-projects.js"

/**
 * The kinds of requirement a Reqcoon project registers, and the prefix every id of that kind carries.
 *
 * The kind is not a free text: an id that sits in the wrong list is a wrong citation, and a
 * citation that cannot be resolved is worse than no citation at all. The prefix is therefore
 * checked, and a mismatch is refused instead of being repaired.
 */
const REQUIREMENT_KINDS = ["prqs", "ucs", "srqs"] as const

type RequirementKind = (typeof REQUIREMENT_KINDS)[number]

const KIND_PREFIX: Record<RequirementKind, string> = {
  prqs: "PRQ-",
  ucs: "UC-",
  srqs: "SRQ-",
}

export type RequirementRefsResult =
  | { ok: true; requirements?: RequirementRefs[] }
  | { ok: false; violations: InputViolation[] }

/**
 * Bring the requirement bindings of one request into the shape the record holds.
 *
 * The agent names plain ids ("SRQ-RAT-140"): the id carries the prefix of its project, and
 * the manifests of the workspace say which project that prefix belongs to. The record keeps
 * the shape it always had - the project with its lists of ids - so that the records that
 * are already stored stay readable.
 *
 * Every id that breaks the rule of the specification is named: a call with one wrong id is
 * refused whole, and the refusal names every wrong id of the call at once.
 */
export function normalizeRequirementRefs(
  raw: unknown,
  projects?: RequirementProjects,
): RequirementRefsResult {
  if (raw === undefined || raw === null) return { ok: true }
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      violations: [
        violationOf(
          REQUIREMENT_ID_RULE,
          JSON.stringify(raw),
          `the value is not a list of requirement ids, e.g. ["${REQUIREMENT_ID_RULE.example}"]`,
        ),
      ],
    }
  }

  const prefixes = projects ? [...projects.keys()] : []
  const violations: InputViolation[] = []
  const byProject = new Map<string, RequirementRefs>()

  for (const entry of raw) {
    if (typeof entry !== "string") {
      violations.push(
        violationOf(
          REQUIREMENT_ID_RULE,
          JSON.stringify(entry),
          `a requirement id is a plain string, e.g. "${REQUIREMENT_ID_RULE.example}"`,
        ),
      )
      continue
    }
    const violation = checkRequirementId(entry, prefixes)
    if (violation) {
      violations.push(violation)
      continue
    }
    const id = trimAround(entry)
    const project = projects?.get(id.split("-")[1] ?? "")
    if (!project) continue
    const kind = kindOf(id)
    if (!kind) continue
    const current = byProject.get(project) ?? { project }
    if ((current[kind] ?? []).includes(id)) continue
    byProject.set(project, withId(current, kind, id))
  }

  if (violations.length > 0) return { ok: false, violations }
  const requirements = [...byProject.values()]
  return { ok: true, ...(requirements.length > 0 ? { requirements } : {}) }
}

/** The kind of a requirement id, read from the prefix it carries. */
function kindOf(id: string): RequirementKind | undefined {
  return REQUIREMENT_KINDS.find((kind) => id.startsWith(KIND_PREFIX[kind]))
}

/** The references of one project with one more id. */
function withId(refs: RequirementRefs, kind: RequirementKind, id: string): RequirementRefs {
  if (kind === "prqs") return { ...refs, prqs: [...(refs.prqs ?? []), id] }
  if (kind === "ucs") return { ...refs, ucs: [...(refs.ucs ?? []), id] }
  return { ...refs, srqs: [...(refs.srqs ?? []), id] }
}

/**
 * The requirements of one request as a single line of text.
 *
 * The line is what the status line and the contract snapshot show: the project, and the ids
 * behind it, so that a reader sees which requirements govern the work without opening the
 * record.
 */
export function formatRequirementRefs(requirements: RequirementRefs[] | undefined): string[] {
  if (!requirements || requirements.length === 0) return []
  const lines: string[] = []
  for (const refs of requirements) {
    const ids = [...(refs.prqs ?? []), ...(refs.ucs ?? []), ...(refs.srqs ?? [])]
    lines.push(`${refs.project}: ${ids.join(", ")}`)
  }
  return lines
}
