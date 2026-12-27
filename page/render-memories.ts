import { el, makeMetaChip, makeReviewPill, makeTelemetryTag, truncateText } from "./element.js"
import type { TaskFacetCount } from "./types.js"

const MEMORIES_PAGE_SIZE = 24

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

function makeCell(label: string, value: number, detail: string, tone?: string): HTMLElement {
  const cell = el("div", "lc-cell")
  if (tone) cell.dataset.tone = tone
  cell.appendChild(el("span", "lc-group-label", label))
  cell.appendChild(el("strong", "lc-cell-value", String(value)))
  cell.appendChild(el("span", "lc-small-print", detail))
  return cell
}

function matchesMemoryScope(mem: MemoryOverviewItem, tag: string, query: string, hideSuperseded: boolean): boolean {
  if (hideSuperseded && mem.supersededBy.length > 0) return false
  if (tag && !mem.tags.includes(tag)) return false
  const needle = query.trim().toLowerCase()
  if (!needle) return true
  return [mem.id, mem.title, mem.date, mem.kind ?? "", mem.tags.join(" "), mem.body].join(" ").toLowerCase().includes(needle)
}

function renderMemoryTicket(
  mem: MemoryOverviewItem,
  memState: MemoriesViewState,
  matchingCount: number,
  callbacks: {
    readonly onChange: () => void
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

/** Render the read-only Memories ledger using the canonical cardstock ticket look. */
export function renderMemoriesView(
  container: HTMLElement,
  data: MemoryOverviewResponse | null,
  memState: MemoriesViewState,
  query: string,
  loading: boolean,
  error: string | null,
  callbacks: {
    readonly onChange: () => void
    readonly onSelectMemory: (mem: MemoryOverviewItem, allMemories: readonly MemoryOverviewItem[]) => void
    readonly onRetry: () => void
  },
): void {
  container.replaceChildren()
  if (error) {
    const box = el("section", "lc-explain-box")
    box.dataset.tone = "bad"
    box.appendChild(el("strong", "lc-explain-label", "Could not load memories"))
    box.appendChild(el("p", "", error))
    const retry = el("button", "lc-button lc-button-small", "Retry")
    retry.type = "button"
    retry.addEventListener("click", callbacks.onRetry)
    box.appendChild(retry)
    container.appendChild(box)
    return
  }
  if (!data || loading) {
    const card = el("section", "lc-card is-compact")
    card.appendChild(el("p", "lc-small-print", "Loading memories…"))
    container.appendChild(card)
    return
  }

  const kpis = el("div", "analytics-kpis")
  kpis.appendChild(makeCell("Active memories", data.counts.active, "Current non-superseded rules & lessons", "accent"))
  kpis.appendChild(makeCell("Total stored", data.counts.total, "Immutable dated knowledge records", "open"))
  kpis.appendChild(makeCell("Superseded", data.counts.superseded, "Replaced by newer memory entries", "other"))
  kpis.appendChild(makeCell("Distinct tags", data.counts.tagsCount, "Filter knowledge by tag below"))
  container.appendChild(kpis)

  const toolbar = el("div", "analytics-toolbar")
  const pills = el("div", "chip-row")
  const supBtn = el("button", "lc-choice-pill", memState.hideSuperseded ? "Active only" : "Including superseded")
  supBtn.type = "button"
  supBtn.setAttribute("aria-pressed", String(memState.hideSuperseded))
  supBtn.addEventListener("click", () => {
    memState.hideSuperseded = !memState.hideSuperseded
    memState.limit = MEMORIES_PAGE_SIZE
    callbacks.onChange()
  })
  pills.appendChild(supBtn)

  const allTagBtn = el("button", "lc-choice-pill", `All tags ${data.counts.total}`)
  allTagBtn.type = "button"
  allTagBtn.setAttribute("aria-pressed", String(!memState.tag))
  allTagBtn.addEventListener("click", () => {
    memState.tag = ""
    memState.limit = MEMORIES_PAGE_SIZE
    callbacks.onChange()
  })
  pills.appendChild(allTagBtn)

  for (const facet of data.tags.slice(0, 12)) {
    const btn = el("button", "lc-choice-pill")
    btn.type = "button"
    btn.setAttribute("aria-pressed", String(memState.tag === facet.name))
    btn.appendChild(document.createTextNode(`${facet.name} `))
    btn.appendChild(el("span", "lc-mono", String(facet.count)))
    btn.addEventListener("click", () => {
      memState.tag = memState.tag === facet.name ? "" : facet.name
      memState.limit = MEMORIES_PAGE_SIZE
      callbacks.onChange()
    })
    pills.appendChild(btn)
  }
  toolbar.appendChild(pills)
  container.appendChild(toolbar)

  const matching = data.memories.filter((m) => matchesMemoryScope(m, memState.tag, query, memState.hideSuperseded))
  if (matching.length === 0) {
    const empty = el("section", "lc-card lc-empty-state")
    empty.appendChild(el("h2", "", "No memories match this filter"))
    empty.appendChild(el("p", "lc-small-print", "Clear search or tag filters, or include superseded memories."))
    container.appendChild(empty)
    return
  }

  const visible = matching.slice(0, memState.limit)
  const panel = el("section", "lc-panel")
  const head = el("div", "lc-panel-head")
  const titleRow = el("div", "chip-row")
  titleRow.appendChild(el("h2", "", "Memories"))
  titleRow.appendChild(el("span", "lc-count", String(matching.length)))
  head.appendChild(titleRow)
  head.appendChild(
    el(
      "span",
      "lc-small-print",
      [memState.hideSuperseded ? "Active only" : "All entries", memState.tag ? `Tag: ${memState.tag}` : ""].filter(Boolean).join(" · "),
    ),
  )
  panel.appendChild(head)

  const panelBody = el("div", "lc-panel-body")
  const grid = el("div", "ticket-grid")
  for (const mem of visible) {
    grid.appendChild(
      renderMemoryTicket(mem, memState, matching.length, {
        onChange: callbacks.onChange,
        onSelectMemory: (selected) => callbacks.onSelectMemory(selected, data.memories),
      }),
    )
  }
  panelBody.appendChild(grid)

  if (matching.length > visible.length) {
    const pager = el("div", "pagination-bar")
    pager.appendChild(el("span", "lc-small-print", `Showing ${visible.length} of ${matching.length} memories`))
    const more = el("button", "lc-button lc-button-small", `Show ${Math.min(MEMORIES_PAGE_SIZE, matching.length - visible.length)} more`)
    more.type = "button"
    more.addEventListener("click", () => {
      memState.limit += MEMORIES_PAGE_SIZE
      callbacks.onChange()
    })
    pager.appendChild(more)
    panelBody.appendChild(pager)
  }
  panel.appendChild(panelBody)
  container.appendChild(panel)
}
