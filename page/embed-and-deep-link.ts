import { el, makeLoadingState } from "./element.js"
import type { DetailDrawerController } from "./drawer-controller.js"
import type { IncidentOverviewResponse } from "./render-incidents.js"
import { renderIncidentDrawer } from "./render-record-drawer.js"
import type { SiblingCockpits } from "./types.js"

/** Query parameter value activating compact IDE side-pane presentation (`?embed=pane`). */
export const EMBED_PANE_VALUE = "pane"

/** Viewport width threshold below which wide Table/Board auto-prefer Cards view. */
export const NARROW_CARDS_BREAKPOINT_PX = 760

/** Return true when the query string explicitly requests `?embed=pane`. */
export function isEmbedPaneSearch(search: string = window.location.search): boolean {
  return new URLSearchParams(search).get("embed") === EMBED_PANE_VALUE
}

/** Apply `<html data-embed="pane">` when `?embed=pane` is active. */
export function applyEmbedPaneMode(search: string = window.location.search): boolean {
  const embedded = isEmbedPaneSearch(search)
  if (embedded) document.documentElement.setAttribute("data-embed", EMBED_PANE_VALUE)
  else document.documentElement.removeAttribute("data-embed")
  return embedded
}

/** Build the full-window URL corresponding to the current view (strip `embed` only). */
export function buildFullViewUrl(
  loc: { readonly pathname: string; readonly search: string; readonly hash: string } = window.location,
): string {
  const params = new URLSearchParams(loc.search)
  params.delete("embed")
  const qs = params.toString()
  return `${loc.pathname || "/"}${qs ? `?${qs}` : ""}${loc.hash || ""}`
}

/** Keep the `.lc-pane-only` "Open full" header link synchronized with the current deep link. */
export function syncOpenFullLink(anchor: HTMLAnchorElement | null = document.getElementById("open-full-link") as HTMLAnchorElement | null): void {
  if (!anchor) return
  anchor.href = buildFullViewUrl()
}

let incidentLoadSeq = 0

/** Fetch `/api/incidents` and render one incident directly inside the shared right-edge Detail Drawer. */
export async function loadIncidentIntoDrawer(
  drawer: DetailDrawerController,
  incidentId: string,
  cockpits: SiblingCockpits,
  onSelectTask: (taskId: string) => void,
): Promise<void> {
  const seq = ++incidentLoadSeq
  drawer.openCustom(
    (badges, titleEl, bodyEl) => {
      badges.replaceChildren()
      titleEl.textContent = `Loading incident ${incidentId}…`
      bodyEl.setAttribute("aria-busy", "true")
      bodyEl.replaceChildren(makeLoadingState(`Loading incident ${incidentId}…`))
    },
    { preserve: "incident" },
  )
  try {
    const res = await fetch("/api/incidents", { cache: "no-store" })
    if (seq !== incidentLoadSeq || !drawer.isOpen()) return
    const payload = (await res.json()) as IncidentOverviewResponse & { detail?: string }
    if (!res.ok) {
      drawer.openCustom(
        (badges, titleEl, bodyEl) => {
          badges.replaceChildren()
          bodyEl.removeAttribute("aria-busy")
          titleEl.textContent = "Incident unavailable"
          bodyEl.replaceChildren(el("p", "lc-small-print", payload.detail || `HTTP ${res.status}`))
        },
        { preserve: "incident" },
      )
      return
    }
    const found = payload.incidents.find((item) => item.id === incidentId)
    drawer.openCustom(
      (badges, titleEl, bodyEl) => {
        bodyEl.removeAttribute("aria-busy")
        if (!found) {
          badges.replaceChildren()
          titleEl.textContent = "Incident not found"
          bodyEl.replaceChildren(el("p", "lc-small-print", `Incident "${incidentId}" was not found.`))
          return
        }
        renderIncidentDrawer(badges, titleEl, bodyEl, found, cockpits, onSelectTask)
      },
      { preserve: "incident" },
    )
  } catch (err) {
    if (seq !== incidentLoadSeq || !drawer.isOpen()) return
    drawer.openCustom(
      (badges, titleEl, bodyEl) => {
        badges.replaceChildren()
        bodyEl.removeAttribute("aria-busy")
        titleEl.textContent = "Failed to load incident"
        bodyEl.replaceChildren(el("p", "lc-small-print", err instanceof Error ? err.message : String(err)))
      },
      { preserve: "incident" },
    )
  }
}
