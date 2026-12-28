import { el, makeEmptyIcon } from "./element.js"
import { setAllProjectsCollapsed } from "./project-groups.js"
import {
  renderMemoryTicket,
  type MemoriesViewState,
  type MemoryOverviewItem,
  type MemoryOverviewResponse,
} from "./render-memory-ticket.js"
import {
  makeExpandCollapseButton,
  makeMemoryTagTally,
  makeProjectFoldCard,
  syncExpandCollapseButton,
  syncFoldCardsOpenState,
} from "./render-project-group.js"
import { groupMemoriesByTag, sliceGroupedMemories, toneForMemoryTagGroup } from "./tag-groups.js"
import type { GroupByMode } from "./types.js"

export type { MemoriesViewState, MemoryOverviewItem, MemoryOverviewResponse }

const MEMORIES_PAGE_SIZE = 24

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

/** Render the read-only Memories ledger using the canonical cardstock ticket look (flat or grouped by tag). */
export function renderMemoriesView(
  container: HTMLElement,
  data: MemoryOverviewResponse | null,
  memState: MemoriesViewState,
  query: string,
  groupBy: GroupByMode,
  collapsedTags: Set<string>,
  loading: boolean,
  error: string | null,
  callbacks: {
    readonly onChange: () => void
    readonly onTagChange: (tag: string) => void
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
    callbacks.onTagChange("")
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
      const next = memState.tag === facet.name ? "" : facet.name
      memState.tag = next
      memState.limit = MEMORIES_PAGE_SIZE
      callbacks.onTagChange(next)
      callbacks.onChange()
    })
    pills.appendChild(btn)
  }
  if (memState.tag && !data.tags.slice(0, 12).some((facet) => facet.name === memState.tag)) {
    const customBtn = el("button", "lc-choice-pill")
    customBtn.type = "button"
    customBtn.setAttribute("aria-pressed", "true")
    customBtn.textContent = memState.tag
    customBtn.addEventListener("click", () => {
      memState.tag = ""
      memState.limit = MEMORIES_PAGE_SIZE
      callbacks.onTagChange("")
      callbacks.onChange()
    })
    pills.appendChild(customBtn)
  }
  toolbar.appendChild(pills)
  const toolbarRight = el("div", "chip-row")
  toolbar.appendChild(toolbarRight)
  container.appendChild(toolbar)

  const matching = data.memories.filter((m) => matchesMemoryScope(m, memState.tag, query, memState.hideSuperseded))
  if (matching.length === 0) {
    const empty = el("section", "lc-empty-state")
    empty.appendChild(makeEmptyIcon())
    empty.appendChild(el("h2", "", "No memories match this filter"))
    empty.appendChild(el("p", "lc-small-print", "Clear search or tag filters, or include superseded memories."))
    container.appendChild(empty)
    return
  }

  if (groupBy === "tag") {
    const allGroups = groupMemoriesByTag(matching)
    const sliced = sliceGroupedMemories(allGroups, memState.limit)
    const visibleTags = sliced.groups.map((entry) => entry.group.tag)

    const stack = el("div", "project-groups-stack")
    let toggleAllBtn: HTMLButtonElement | undefined
    if (visibleTags.length > 1) {
      toggleAllBtn = makeExpandCollapseButton(visibleTags, collapsedTags, (shouldCollapse) => {
        setAllProjectsCollapsed(visibleTags, collapsedTags, shouldCollapse)
        syncFoldCardsOpenState(stack, collapsedTags)
        if (toggleAllBtn !== undefined) {
          syncExpandCollapseButton(toggleAllBtn, visibleTags, collapsedTags)
        }
      })
      toolbarRight.appendChild(toggleAllBtn)
    }
    toolbarRight.appendChild(
      el(
        "span",
        "lc-small-print",
        `${allGroups.length} tag${allGroups.length === 1 ? "" : "s"} · ${matching.length} memor${matching.length === 1 ? "y" : "ies"}`,
      ),
    )

    for (const { group, visibleMemories, totalInGroup } of sliced.groups) {
      const body = el("div", "project-group-content")
      const grid = el("div", "ticket-grid")
      for (const mem of visibleMemories) {
        grid.appendChild(
          renderMemoryTicket(mem, memState, matching.length, {
            onChange: callbacks.onChange,
            onTagChange: callbacks.onTagChange,
            onSelectMemory: (selected) => callbacks.onSelectMemory(selected, data.memories),
          }),
        )
      }
      body.appendChild(grid)
      if (visibleMemories.length < totalInGroup) {
        body.appendChild(
          el(
            "p",
            "lc-small-print",
            `Showing ${visibleMemories.length} of ${totalInGroup} memories under ${group.tag} — use "Show more" below.`,
          ),
        )
      }

      const countLabel =
        visibleMemories.length < totalInGroup ? `${visibleMemories.length}/${totalInGroup}` : String(totalInGroup)
      stack.appendChild(
        makeProjectFoldCard({
          project: group.tag,
          headingTag: "h2",
          countLabel,
          tone: toneForMemoryTagGroup(group),
          tally: makeMemoryTagTally(group),
          isCollapsed: collapsedTags.has(group.tag),
          body,
          onToggle: (collapsed) => {
            if (collapsed) collapsedTags.add(group.tag)
            else collapsedTags.delete(group.tag)
            if (toggleAllBtn !== undefined) {
              syncExpandCollapseButton(toggleAllBtn, visibleTags, collapsedTags)
            }
          },
        }),
      )
    }
    container.appendChild(stack)

    if (sliced.totalCount > sliced.shownCount) {
      const pager = el("div", "pagination-bar")
      const hiddenNote =
        sliced.hiddenGroupsCount > 0
          ? ` (${sliced.hiddenGroupsCount} more tag${sliced.hiddenGroupsCount === 1 ? "" : "s"} hidden)`
          : ""
      pager.appendChild(
        el("span", "lc-small-print", `Showing ${sliced.shownCount} of ${sliced.totalCount} tagged entries${hiddenNote}`),
      )
      const more = el(
        "button",
        "lc-button lc-button-small",
        `Show ${Math.min(MEMORIES_PAGE_SIZE, sliced.totalCount - sliced.shownCount)} more`,
      )
      more.type = "button"
      more.addEventListener("click", () => {
        memState.limit += MEMORIES_PAGE_SIZE
        callbacks.onChange()
      })
      pager.appendChild(more)
      container.appendChild(pager)
    }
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
        onTagChange: callbacks.onTagChange,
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
