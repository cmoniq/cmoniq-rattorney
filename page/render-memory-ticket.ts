import { el, makeMetaChip, truncateText } from "./element.js"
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

/**
 * Render one memory entry as a flat copper-ruled knowledge index card (`lc-rat-memory`),
 * visually distinct from actionable perforated work tickets and comic speech balloons.
 */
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
    "lc-rat-memory",
    isFocused ? "is-selected" : "",
    isSuperseded ? "is-superseded" : "",
  ]
    .filter(Boolean)
    .join(" ")

  const card = el("article", classes)
  card.dataset.memoryId = mem.id
  card.tabIndex = 0
  card.setAttribute("role", "button")
  card.setAttribute("aria-label", `${mem.title} (${isSuperseded ? "superseded" : "active"} memory)`)
  card.title = mem.id
  if (isFocused) card.setAttribute("aria-current", "true")

  const head = el("div", "lc-rat-memory-head")
  const datePart = mem.date || mem.createdAt.slice(0, 10)
  head.appendChild(el("span", "", [datePart, mem.kind].filter(Boolean).join(" · ")))

  const statusWrap = el("span", "chip-row")
  const dot = el("span", "lc-dot")
  dot.setAttribute("aria-hidden", "true")
  dot.dataset.tone = isSuperseded ? "other" : "good"
  statusWrap.appendChild(dot)
  statusWrap.appendChild(el("span", "", isSuperseded ? "Superseded" : "Active"))
  head.appendChild(statusWrap)
  card.appendChild(head)

  card.appendChild(el("div", "lc-rat-memory-title", mem.title))

  const preview = truncateText(mem.body, 160)
  if (preview) {
    card.appendChild(el("p", "lc-rat-memory-excerpt", preview))
  }

  const foot = el("div", "lc-rat-memory-foot")
  for (const tag of mem.tags.slice(0, 3)) {
    foot.appendChild(makeMetaChip(tag))
  }
  if (mem.tags.length > 3) {
    foot.appendChild(makeMetaChip(`+${mem.tags.length - 3}`, "other"))
  }
  for (const oldId of mem.supersedes.slice(0, 1)) {
    const jump = el("button", "lc-text-button", `Supersedes ${oldId.slice(0, 22)}`)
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
    foot.appendChild(jump)
  }
  for (const newerId of mem.supersededBy.slice(0, 1)) {
    const jump = el("button", "lc-text-button", `Replaced by ${newerId.slice(0, 22)}`)
    jump.type = "button"
    jump.addEventListener("click", (event) => {
      event.stopPropagation()
      memState.focusedId = newerId
      callbacks.onChange()
    })
    foot.appendChild(jump)
  }
  if (foot.childElementCount > 0) card.appendChild(foot)

  card.addEventListener("click", () => callbacks.onSelectMemory(mem))
  card.addEventListener("keydown", (event) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      callbacks.onSelectMemory(mem)
    }
  })

  return card
}
