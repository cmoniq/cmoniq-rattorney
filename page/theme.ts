import { byId } from "./element.js"

const STORED_THEME_KEY = "rattorney:theme"
export type Theme = "dark" | "light"

/** Read the currently active Ligne Claire theme from the document root. */
export function readActiveTheme(): Theme {
  if (typeof document === "undefined" || !document.documentElement?.dataset) return "dark"
  return document.documentElement.dataset.theme === "light" ? "light" : "dark"
}

function storeTheme(theme: Theme): void {
  try {
    localStorage.setItem(STORED_THEME_KEY, theme)
  } catch {
    // Ignore storage quota / privacy rejections while keeping live session theme working.
  }
}

function stripThemeQueryParam(): void {
  try {
    const parsed = new URL(window.location.href)
    if (!parsed.searchParams.has("theme")) return
    parsed.searchParams.delete("theme")
    const qs = parsed.searchParams.toString()
    const next = `${parsed.pathname || "/"}${qs ? `?${qs}` : ""}${parsed.hash || ""}`
    window.history.replaceState(null, "", next)
  } catch {
    // Optional history cleanup.
  }
}

/** Update every rendered cross-cockpit anchor's `?theme=` parameter when the user toggles Light/Dark. */
export function syncCockpitThemeLinks(theme: Theme): void {
  if (typeof document === "undefined") return
  for (const anchor of document.querySelectorAll<HTMLAnchorElement>("a[data-cockpit-link]")) {
    try {
      const parsed = new URL(anchor.href)
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") continue
      parsed.searchParams.set("theme", theme)
      anchor.href = parsed.toString()
    } catch {
      // Ignore malformed anchors.
    }
  }
}

function readInitialTheme(): Theme {
  const urlTheme = new URLSearchParams(window.location.search).get("theme")
  if (urlTheme === "light" || urlTheme === "dark") {
    storeTheme(urlTheme)
    stripThemeQueryParam()
    return urlTheme
  }
  try {
    const stored = localStorage.getItem(STORED_THEME_KEY)
    if (stored === "light" || stored === "dark") return stored
  } catch {
    // Storage may be unavailable in strict browser privacy modes; default to dark stock.
  }
  return "dark"
}

/** Initialize the Ligne Claire Dark/Light cardstock theme toggle with full light parity. */
export function startTheme(): void {
  const toggle = byId("theme-btn")
  let current: Theme = readInitialTheme()

  const apply = (): void => {
    document.documentElement.dataset.theme = current
    toggle.setAttribute("aria-checked", String(current === "dark"))
    syncCockpitThemeLinks(current)
  }

  toggle.addEventListener("click", () => {
    current = current === "dark" ? "light" : "dark"
    storeTheme(current)
    apply()
  })

  apply()
}
