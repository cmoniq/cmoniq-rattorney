import { byId } from "./element.js"

const STORED_THEME_KEY = "rattorney:theme"
type Theme = "dark" | "light"

function readInitialTheme(): Theme {
  const urlTheme = new URLSearchParams(window.location.search).get("theme")
  if (urlTheme === "light" || urlTheme === "dark") return urlTheme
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
  }

  toggle.addEventListener("click", () => {
    current = current === "dark" ? "light" : "dark"
    try {
      localStorage.setItem(STORED_THEME_KEY, current)
    } catch {
      // Ignore storage quota / privacy rejections while keeping live session theme working.
    }
    apply()
  })

  apply()
}
