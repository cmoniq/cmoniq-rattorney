import { el } from "./element.js"
import { makeStructureIcon, type StructureIconKind } from "./structure-icons.js"

export const MAX_ABOVE_FOLD_NEEDS_ROWS = 4
export const MIN_FILTER_STRIP_ITEMS = 6

export type NeedCategoryFilter = "all" | "live" | "human-handoff" | "incident" | "conflict" | "blocked" | "worker"

export interface NeedCategoryCount {
  readonly key: Exclude<NeedCategoryFilter, "all">
  readonly label: string
  readonly icon: StructureIconKind
  readonly count: number
  readonly tone?: string
}

/**
 * Mount a quiet interactive `lc-cue-strip is-quiet` category filter (when >= 2 categories exist)
 * and above-the-fold row cap (`MAX_ABOVE_FOLD_NEEDS_ROWS`) onto the `Needs you now` zone body.
 */
export function attachNeedsCategoryFilter(input: {
  readonly body: HTMLElement
  readonly list: HTMLElement
  readonly rows: readonly HTMLElement[]
  readonly categories: readonly NeedCategoryCount[]
  readonly totalNeeds: number
}): void {
  const { body, list, rows, categories, totalNeeds } = input
  const activeCategories = categories.filter((c) => c.count > 0)

  let activeFilter: NeedCategoryFilter = "all"
  let expandedAll = false
  const cueButtons: Array<{ readonly key: NeedCategoryFilter; readonly btn: HTMLButtonElement }> = []

  const expandWrap = el("div", "chip-row overview-overflow-row")
  const expandBtn = el("button", "lc-text-button", "")
  expandBtn.type = "button"
  expandBtn.dataset.action = "overview-needs-expand"

  const applyVisibility = (): void => {
    const matching = rows.filter((r) => activeFilter === "all" || r.dataset.attentionKind === activeFilter)
    const cap = expandedAll || activeFilter !== "all" ? matching.length : MAX_ABOVE_FOLD_NEEDS_ROWS
    let shown = 0
    for (const r of rows) {
      const ok = activeFilter === "all" || r.dataset.attentionKind === activeFilter
      if (ok && shown < cap) {
        r.hidden = false
        shown += 1
      } else {
        r.hidden = true
      }
    }
    const hiddenCount = matching.length - shown
    if (hiddenCount > 0) {
      expandBtn.textContent = `Show +${hiddenCount} more waiting`
      expandWrap.hidden = false
    } else if (expandedAll && matching.length > MAX_ABOVE_FOLD_NEEDS_ROWS) {
      expandBtn.textContent = "Show fewer"
      expandWrap.hidden = false
    } else {
      expandWrap.hidden = true
    }
    for (const item of cueButtons) {
      item.btn.setAttribute("aria-pressed", String(item.key === activeFilter))
    }
  }

  if (activeCategories.length > 1 && totalNeeds >= MIN_FILTER_STRIP_ITEMS) {
    const cueStrip = el("div", "lc-cue-strip is-quiet")
    cueStrip.setAttribute("role", "group")
    cueStrip.setAttribute("aria-label", "Filter attention items by category")

    const allBtn = el("button", "lc-cue-item")
    allBtn.type = "button"
    allBtn.setAttribute("aria-pressed", "true")
    allBtn.appendChild(makeStructureIcon("queue"))
    allBtn.appendChild(el("span", "", "All"))
    allBtn.appendChild(el("strong", "", String(totalNeeds)))
    allBtn.addEventListener("click", () => {
      activeFilter = "all"
      applyVisibility()
    })
    cueStrip.appendChild(allBtn)
    cueButtons.push({ key: "all", btn: allBtn })

    for (const cat of activeCategories) {
      const btn = el("button", "lc-cue-item")
      btn.type = "button"
      btn.setAttribute("aria-pressed", "false")
      btn.appendChild(makeStructureIcon(cat.icon))
      btn.appendChild(el("span", "", cat.label))
      btn.appendChild(el("strong", "", String(cat.count)))
      btn.addEventListener("click", () => {
        activeFilter = activeFilter === cat.key ? "all" : cat.key
        applyVisibility()
      })
      cueStrip.appendChild(btn)
      cueButtons.push({ key: cat.key, btn })
    }
    body.appendChild(cueStrip)
  }

  for (const r of rows) list.appendChild(r)
  body.appendChild(list)

  expandBtn.addEventListener("click", () => {
    expandedAll = !expandedAll
    applyVisibility()
  })
  expandWrap.appendChild(expandBtn)
  applyVisibility()
  body.appendChild(expandWrap)
}
