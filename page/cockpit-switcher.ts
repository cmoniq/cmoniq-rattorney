/**
 * Dynamic live-probed top-bar `Cockpits` switcher and `Ctrl+K` quick-jump palette.
 *
 * Fetches `GET /api/cockpits` on boot, on window focus, and on menu/palette open (`?refresh=1`)
 * so the switcher automatically expands when sibling UIs start and shrinks to hidden when none
 * are running. Links navigate in the same tab (2B); Ctrl/middle-click opens a new tab natively.
 */
import { propagateCockpitParams } from "./cockpit-urls.js"
import { byId, el } from "./element.js"
import { collectPaletteActions, type PaletteAction } from "./palette-actions.js"
import type { AvailableCockpit } from "./types.js"

interface CockpitsApiResponse {
  readonly available?: readonly AvailableCockpit[]
}

export interface CockpitSwitcherHandle {
  refresh(force?: boolean): Promise<void>
  openPalette(): void
  isOpen(): boolean
  close(): void
}

function formatHost(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl)
    const path = parsed.pathname === "/" ? "" : parsed.pathname
    return `${parsed.host}${path}`
  } catch {
    return rawUrl
  }
}

function safeHref(rawUrl: string): string | undefined {
  const trimmed = rawUrl.trim().replace(/\/+$/, "")
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return undefined
  return propagateCockpitParams(`${trimmed}/`)
}

const SIBLING_BRAND_SLUGS = [
  "tracehound-pro",
  "rizzstructions",
  "benchhound",
  "converseal",
  "tracehound",
  "rattorney",
  "reqcoon",
  "wotter",
] as const

function resolveSiblingBrandSlug(tool: string, label: string): string | null {
  const rawTool = tool.trim().toLowerCase()
  const key = `${rawTool} ${label.trim().toLowerCase()}`
  if (rawTool === "tracehound-ui" || rawTool === "tracehound-pro" || key.includes("tracehound pro")) {
    return "tracehound-pro"
  }
  for (const slug of SIBLING_BRAND_SLUGS) {
    if (rawTool === slug || key.includes(slug)) return slug
  }
  return null
}

function buildCockpitRow(item: AvailableCockpit, active: boolean): HTMLAnchorElement | null {
  const href = safeHref(item.url)
  if (!href) return null
  const label = item.label || item.tool
  const link = el("a", "lc-row")
  link.href = href
  link.dataset.cockpitLink = "1"
  if (active) link.setAttribute("aria-current", "true")

  const main = el("span", "lc-row-main")
  const slug = resolveSiblingBrandSlug(item.tool, label)
  if (slug) {
    const brandWrap = el("span", "lc-brand-switcher-row-brand")
    const lockup = el("span", "lc-brand-lockup")
    const darkImg = el("img", "lc-brand-lockup-img is-dark")
    darkImg.src = `brand-lockup-${slug}-dark.svg`
    darkImg.alt = label
    darkImg.height = 24
    const lightImg = el("img", "lc-brand-lockup-img is-light")
    lightImg.src = `brand-lockup-${slug}-light.svg`
    lightImg.alt = label
    lightImg.height = 24
    let fellBack = false
    const fallbackToText = (): void => {
      if (fellBack) return
      fellBack = true
      brandWrap.replaceWith(el("span", "lc-row-name", label))
    }
    darkImg.addEventListener("error", fallbackToText)
    lightImg.addEventListener("error", fallbackToText)
    lockup.append(darkImg, lightImg)
    brandWrap.appendChild(lockup)
    main.appendChild(brandWrap)
  } else {
    main.appendChild(el("span", "lc-row-name", label))
  }
  main.appendChild(el("span", "lc-row-detail", formatHost(item.url)))

  const dot = el("span", "lc-dot")
  dot.dataset.tone = "good"
  dot.setAttribute("aria-hidden", "true")
  link.append(main, dot)
  return link
}

type PaletteEntry =
  | { readonly kind: "cockpit"; readonly item: AvailableCockpit }
  | PaletteAction

export function mountCockpitSwitcher(elements: {
  readonly menuBtn: HTMLButtonElement
  readonly countEl: HTMLElement
  readonly popoverEl: HTMLElement
  readonly listEl: HTMLElement
  readonly openPaletteBtn: HTMLButtonElement
  readonly dialogEl: HTMLDialogElement
  readonly searchInput: HTMLInputElement
  readonly paletteListEl: HTMLElement
  readonly paletteEmptyEl: HTMLElement
  readonly closePaletteBtn: HTMLButtonElement
}): CockpitSwitcherHandle {
  let available: readonly AvailableCockpit[] = []
  let entries: readonly PaletteEntry[] = []
  let selectedIdx = 0
  let previousFocus: HTMLElement | null = null

  const closePopover = (): void => {
    elements.popoverEl.hidden = true
    elements.menuBtn.setAttribute("aria-expanded", "false")
  }

  const closePalette = (): void => {
    if (elements.dialogEl.open) elements.dialogEl.close()
    if (previousFocus) {
      previousFocus.focus()
      previousFocus = null
    }
  }

  const renderPopoverList = (): void => {
    elements.listEl.replaceChildren()
    const hasSiblings = available.length > 0
    elements.menuBtn.disabled = !hasSiblings
    if (hasSiblings) {
      elements.menuBtn.title = "Switch live Cmoniq cockpit (Ctrl+K)"
      elements.menuBtn.setAttribute("aria-label", "rattorney — switch live Cmoniq cockpit")
    } else {
      elements.menuBtn.removeAttribute("title")
      elements.menuBtn.removeAttribute("aria-label")
    }
    elements.countEl.textContent = String(available.length)
    elements.countEl.hidden = !hasSiblings
    if (!hasSiblings) {
      closePopover()
      return
    }
    for (const item of available) {
      const row = buildCockpitRow(item, false)
      if (row) elements.listEl.appendChild(row)
    }
  }

  const renderPaletteList = (): void => {
    const q = elements.searchInput.value.trim().toLowerCase()
    const matchedCockpits = q
      ? available.filter(
          (item) =>
            item.label.toLowerCase().includes(q) ||
            item.tool.toLowerCase().includes(q) ||
            item.url.toLowerCase().includes(q),
        )
      : available
    const matchedActions = collectPaletteActions().filter(
      (act) => !q || act.label.toLowerCase().includes(q) || act.detail.toLowerCase().includes(q) || act.keywords.includes(q),
    )
    entries = [...matchedCockpits.map((item): PaletteEntry => ({ kind: "cockpit", item })), ...matchedActions]
    if (selectedIdx >= entries.length) selectedIdx = Math.max(0, entries.length - 1)
    elements.paletteListEl.replaceChildren()
    elements.paletteEmptyEl.hidden = entries.length > 0
    if (entries.length === 0) {
      elements.paletteEmptyEl.textContent = q
        ? `No cockpit or action matches "${elements.searchInput.value.trim()}".`
        : "No cockpits or actions available."
      return
    }
    let idx = 0
    if (matchedCockpits.length > 0) {
      const group = el("div", "cockpits-palette-group")
      group.appendChild(el("p", "lc-group-label", "Live cockpits"))
      const nav = el("nav", "lc-row-list")
      nav.setAttribute("aria-label", "Live cockpits")
      for (const item of matchedCockpits) {
        const row = buildCockpitRow(item, idx === selectedIdx)
        if (row) nav.appendChild(row)
        idx += 1
      }
      group.appendChild(nav)
      elements.paletteListEl.appendChild(group)
    }
    if (matchedActions.length > 0) {
      const group = el("div", "cockpits-palette-group")
      group.appendChild(el("p", "lc-group-label", "Quick actions"))
      const list = el("div", "lc-row-list")
      for (const act of matchedActions) {
        const btn = el("button", "lc-row")
        btn.type = "button"
        if (idx === selectedIdx) btn.setAttribute("aria-current", "true")
        const main = el("span", "lc-row-main")
        main.append(el("span", "lc-row-name", act.label), el("span", "lc-row-detail", act.detail))
        btn.appendChild(main)
        btn.addEventListener("click", () => {
          closePalette()
          act.run()
        })
        list.appendChild(btn)
        idx += 1
      }
      group.appendChild(list)
      elements.paletteListEl.appendChild(group)
    }
    elements.paletteListEl.querySelector('[aria-current="true"]')?.scrollIntoView({ block: "nearest" })
  }

  const refresh = async (force = false): Promise<void> => {
    try {
      const res = await fetch(force ? "/api/cockpits?refresh=1" : "/api/cockpits", { cache: "no-store" })
      if (!res.ok) return
      const payload = (await res.json()) as CockpitsApiResponse
      available = Array.isArray(payload.available) ? payload.available : []
      renderPopoverList()
      if (elements.dialogEl.open) renderPaletteList()
    } catch {
      // Fail open on transient network blips.
    }
  }

  const openPalette = (): void => {
    closePopover()
    previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
    elements.searchInput.value = ""
    selectedIdx = 0
    renderPaletteList()
    if (!elements.dialogEl.open) elements.dialogEl.showModal()
    elements.searchInput.focus()
    void refresh(true)
  }

  elements.menuBtn.addEventListener("click", (evt) => {
    if (elements.menuBtn.disabled) return
    evt.stopPropagation()
    const opening = elements.popoverEl.hidden
    elements.popoverEl.hidden = !opening
    elements.menuBtn.setAttribute("aria-expanded", opening ? "true" : "false")
    if (opening) void refresh(true)
  })

  elements.openPaletteBtn.addEventListener("click", () => openPalette())
  elements.closePaletteBtn.addEventListener("click", () => closePalette())

  elements.dialogEl.addEventListener("cancel", (evt) => {
    evt.preventDefault()
    closePalette()
  })
  elements.dialogEl.addEventListener("click", (evt) => {
    if (evt.target === elements.dialogEl) closePalette()
  })

  elements.searchInput.addEventListener("input", () => {
    selectedIdx = 0
    renderPaletteList()
  })

  elements.searchInput.addEventListener("keydown", (evt) => {
    if (evt.key === "ArrowDown") {
      evt.preventDefault()
      if (entries.length > 0) {
        selectedIdx = (selectedIdx + 1) % entries.length
        renderPaletteList()
      }
    } else if (evt.key === "ArrowUp") {
      evt.preventDefault()
      if (entries.length > 0) {
        selectedIdx = (selectedIdx - 1 + entries.length) % entries.length
        renderPaletteList()
      }
    } else if (evt.key === "Enter") {
      const chosen = entries[selectedIdx]
      if (!chosen) return
      evt.preventDefault()
      if (chosen.kind === "action") {
        closePalette()
        chosen.run()
        return
      }
      const href = safeHref(chosen.item.url)
      // ajax-reload-allow: cross-tool-navigation — jumps to a sibling Cmoniq cockpit on another origin/port
      if (href) window.location.assign(href)
    }
  })

  document.addEventListener("click", (evt) => {
    if (!elements.popoverEl.hidden && !elements.popoverEl.contains(evt.target as Node)) {
      closePopover()
    }
  })

  window.addEventListener("keydown", (evt) => {
    if ((evt.ctrlKey || evt.metaKey) && !evt.altKey && evt.key.toLowerCase() === "k") {
      evt.preventDefault()
      if (elements.dialogEl.open) closePalette()
      else openPalette()
      return
    }
    if (evt.key === "Escape" && !elements.popoverEl.hidden) {
      evt.preventDefault()
      closePopover()
      elements.menuBtn.focus()
    }
  })

  window.addEventListener("focus", () => void refresh(true))
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) void refresh(true)
  })

  void refresh(false)

  return {
    refresh,
    openPalette,
    isOpen: () => elements.dialogEl.open || !elements.popoverEl.hidden,
    close: () => {
      closePopover()
      closePalette()
    },
  }
}

export function mountDefaultCockpitSwitcher(): CockpitSwitcherHandle {
  return mountCockpitSwitcher({
    menuBtn: byId<HTMLButtonElement>("cockpits-menu-btn"),
    countEl: byId("cockpits-count"),
    popoverEl: byId("cockpits-popover"),
    listEl: byId("cockpit-links"),
    openPaletteBtn: byId<HTMLButtonElement>("cockpits-palette-trigger"),
    dialogEl: byId<HTMLDialogElement>("cockpits-palette"),
    searchInput: byId<HTMLInputElement>("cockpits-palette-search"),
    paletteListEl: byId("cockpits-palette-list"),
    paletteEmptyEl: byId("cockpits-palette-empty"),
    closePaletteBtn: byId<HTMLButtonElement>("cockpits-palette-close"),
  })
}
