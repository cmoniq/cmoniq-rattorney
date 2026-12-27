import { el, makeMetaChip, makeReviewPill, makeTelemetryTag, truncateText } from "./element.js"
import type { TaskFacetCount } from "./types.js"

export interface MemoryOverviewItem {
  readonly id: string
  readonly title: string
  readonly date: string
  readonly kind?: string
  readonly tags: readonly string[]
  readonly body: string
  readonly supersedes: readonly string[]
  readonly supersededBy: readonly string[]
  readonly createdAt: string
}

export interface MemoryOverviewResponse {
  readonly generatedAt: string
  readonly readOnly: true
  readonly counts: {
    readonly total: number
    readonly active: number
    readonly superseded: number
    readonly tagsCount: number
  }
  readonly tags: readonly TaskFacetCount[]
  readonly memories: readonly MemoryOverviewItem[]
}

export interface MemoriesViewState {
  tag: string
  hideSuperseded: boolean
  limit: number
  focusedId: string
}

function kindForMemory(mem: MemoryOverviewItem, isSuperseded: boolean): string {
  if (isSuperseded) return "doc"
  switch (mem.kind) {
    case "decision":
      return "srq"
    case "mechanism":
      return "uc"
    case "lesson":
    case "convention":
      return "impl"
    default:
      return "uc"
  }
}

/** Render one memory entry using the canonical multi-ply cardstock ticket (`lc-card-ticket`). */
export function renderMemoryTicket(
  mem: MemoryOverviewItem,
  memState: MemoriesViewState,
  matchingCount: number,
  callbacks: {
    readonly onChange: () => void
    readonly onTagChange?: (tag: string) => void
    readonly onSelectMemory: (mem: MemoryOverviewItem) => void
  },
): HTMLElement {
  const isSuperseded = mem.supersededBy.length > 0
  const isFocused = memState.focusedId === mem.id

  const classes = [
    "lc-card-ticket",
    "ticket-item",
    isFocused ? "is-selected" : "",
    isSuperseded ? "is-orphan" : "",
  ]
    .filter(Boolean)
    .join(" ")

  const ticket = el("article", classes)
  ticket.dataset.kind = kindForMemory(mem, isSuperseded)
  ticket.dataset.memoryId = mem.id
  ticket.tabIndex = 0
  ticket.setAttribute("role", "button")
  ticket.setAttribute("aria-label", `${mem.title} (${isSuperseded ? "superseded" : "active"} memory)`)
  if (isFocused) ticket.setAttribute("aria-current", "true")

  ticket.appendChild(el("div", "lc-card-stripe"))

  const body = el("div", "lc-card-body")
  const meta = el("div", "lc-card-meta")
  meta.appendChild(el("span", "", mem.date || mem.createdAt.slice(0, 10)))

  if (mem.kind) {
    const kindBadge = el("span", "lc-kind-badge is-quiet", mem.kind)
    kindBadge.dataset.kind = kindForMemory(mem, isSuperseded)
    meta.appendChild(kindBadge)
  }

  const idLabel = el("span", "ticket-time lc-mono", mem.id.length > 26 ? `${mem.id.slice(0, 25)}…` : mem.id)
  idLabel.title = mem.id
  meta.appendChild(idLabel)
  body.appendChild(meta)

  body.appendChild(el("div", "lc-card-prose ticket-title", mem.title))

  const chips = el("div", "chip-row")
  for (const tag of mem.tags.slice(0, 5)) {
    chips.appendChild(makeMetaChip(tag, undefined, "Tag"))
  }
  if (mem.tags.length > 5) {
    chips.appendChild(makeMetaChip(`+${mem.tags.length - 5}`, "other"))
  }
  for (const oldId of mem.supersedes) {
    const jump = el("button", "lc-text-button", `Supersedes ${oldId.slice(0, 24)}`)
    jump.type = "button"
    jump.addEventListener("click", (event) => {
      event.stopPropagation()
      memState.hideSuperseded = false
      memState.tag = ""
      callbacks.onTagChange?.("")
      memState.focusedId = oldId
      memState.limit = Math.max(memState.limit, matchingCount)
      callbacks.onChange()
    })
    chips.appendChild(jump)
  }
  for (const newerId of mem.supersededBy) {
    const jump = el("button", "lc-text-button", `Replaced by ${newerId.slice(0, 24)}`)
    jump.type = "button"
    jump.addEventListener("click", (event) => {
      event.stopPropagation()
      memState.focusedId = newerId
      callbacks.onChange()
    })
    chips.appendChild(jump)
  }
  if (chips.childElementCount > 0) body.appendChild(chips)

  const preview = truncateText(mem.body, 140)
  if (preview) {
    body.appendChild(el("p", "lc-small-print ticket-note", preview))
  }
  ticket.appendChild(body)

  const stub = el("div", "lc-card-stub")
  const topNotch = el("span", "lc-stub-notch top")
  topNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(topNotch)

  const openBtn = el("button", "lc-button lc-button-small ticket-open-btn", "Details")
  openBtn.type = "button"
  openBtn.setAttribute("aria-label", `Open memory ${mem.title}`)
  openBtn.addEventListener("click", (event) => {
    event.stopPropagation()
    callbacks.onSelectMemory(mem)
  })
  stub.appendChild(openBtn)

  stub.appendChild(makeTelemetryTag(isSuperseded ? "superseded" : "active", isSuperseded ? "st-quiet" : "st-aligned"))
  if (mem.kind) {
    stub.appendChild(makeReviewPill("Kind", mem.kind, isSuperseded ? "quiet" : undefined))
  }
  stub.appendChild(
    makeReviewPill(
      "Tags",
      String(mem.tags.length),
      mem.tags.length > 0 ? undefined : "quiet",
    ),
  )
  if (mem.supersedes.length > 0) {
    stub.appendChild(makeReviewPill("Updates", String(mem.supersedes.length), "good"))
  }

  const botNotch = el("span", "lc-stub-notch bot")
  botNotch.setAttribute("aria-hidden", "true")
  stub.appendChild(botNotch)
  ticket.appendChild(stub)

  ticket.addEventListener("click", () => callbacks.onSelectMemory(mem))
  ticket.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      callbacks.onSelectMemory(mem)
    }
  })

  return ticket
}
