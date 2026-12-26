/** Metadata and Ligne Claire visual semantics for well-known rattorney system/convention chains. */

export const SPECIAL_CHAIN_IDS = [
  "batch-delivery",
  "project-maintenance",
  "deferred",
  "audit-plans",
] as const

export type SpecialChainId = (typeof SPECIAL_CHAIN_IDS)[number]

export interface SpecialChainSpec {
  readonly id: SpecialChainId
  readonly title: string
  readonly badge: string
  readonly kind: "srq" | "impl" | "doc" | "epi"
  readonly tone: "accent" | "good" | "other" | "draft"
  readonly summary: string
  readonly order: number
}

const SPECIAL_CHAIN_MAP: Readonly<Record<SpecialChainId, SpecialChainSpec>> = {
  "batch-delivery": {
    id: "batch-delivery",
    title: "Batch Delivery Queue",
    badge: "Batch Queue",
    kind: "srq",
    tone: "accent",
    summary:
      "Requirement-driven autonomous implementation queue (reqoncile -> quotapus -> taskybara). Promote backlog items to open when ready to run.",
    order: 0,
  },
  "project-maintenance": {
    id: "project-maintenance",
    title: "Project Maintenance",
    badge: "Maintenance",
    kind: "impl",
    tone: "good",
    summary:
      "Opportunistic per-project drift sweeps created by rattorney task maintenance (at most one active pass per project with cooldown).",
    order: 1,
  },
  deferred: {
    id: "deferred",
    title: "Deferred Parking Lot",
    badge: "Deferred",
    kind: "doc",
    tone: "other",
    summary:
      "Intentionally parked concerns kept out of active flow by convention (blocked/backlog) until promoted back to open.",
    order: 2,
  },
  "audit-plans": {
    id: "audit-plans",
    title: "Automated Audit Plans",
    badge: "Audit Plans",
    kind: "epi",
    tone: "draft",
    summary:
      "Machine-generated reqoncile audit runs executed directly by taskybara without an interactive agent worktree.",
    order: 3,
  },
}

/** Return the special-chain visual specification when `chain` is a known system/convention bucket. */
export function getSpecialChainSpec(chain: string | undefined): SpecialChainSpec | undefined {
  if (!chain) return undefined
  return SPECIAL_CHAIN_MAP[chain as SpecialChainId]
}

/** Whether `chain` names one of the four well-known system/convention buckets rather than a feature chain. */
export function isSpecialChain(chain: string | undefined): chain is SpecialChainId {
  return getSpecialChainSpec(chain) !== undefined
}
