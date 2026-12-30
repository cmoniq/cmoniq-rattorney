/** Quick-action collector for rattorney's unified `Ctrl+K` Command Palette. */

export interface PaletteAction {
  readonly kind: "action"
  readonly label: string
  readonly detail: string
  readonly keywords: string
  readonly run: () => void
}

export function collectPaletteActions(): PaletteAction[] {
  const actions: PaletteAction[] = []
  const themeBtn = document.getElementById("theme-btn")
  if (themeBtn) {
    const isLight = document.documentElement.dataset.theme === "light"
    actions.push({
      kind: "action",
      label: isLight ? "Switch to Dark theme" : "Switch to Light theme",
      detail: "Theme · persists across cockpits",
      keywords: "theme light dark mode toggle appearance",
      run: () => themeBtn.click(),
    })
  }
  for (const tab of document.querySelectorAll<HTMLButtonElement>("#workspace-switcher button.lc-win-tab")) {
    const ws = tab.dataset.workspace ?? ""
    const title = (tab.querySelector("span")?.textContent ?? tab.textContent ?? ws).trim()
    if (!title) continue
    actions.push({
      kind: "action",
      label: `Workspace: ${title}`,
      detail: "Workspace · switch active tab",
      keywords: `workspace tab view ${title.toLowerCase()} ${ws.toLowerCase()}`,
      run: () => tab.click(),
    })
  }
  const refreshBtn = document.getElementById("refresh-btn") as HTMLButtonElement | null
  if (refreshBtn && !refreshBtn.disabled) {
    actions.push({
      kind: "action",
      label: "Refresh tasks",
      detail: "Action · reload tasks and sync state",
      keywords: "refresh reload sync tasks",
      run: () => refreshBtn.click(),
    })
  }
  const backendBtn = document.getElementById("backend-btn") as HTMLButtonElement | null
  if (backendBtn && !backendBtn.disabled) {
    actions.push({
      kind: "action",
      label: "Open Backend status",
      detail: "Action · inspect store and sync legs",
      keywords: "backend store sync health status",
      run: () => backendBtn.click(),
    })
  }
  const isPane = document.documentElement.getAttribute("data-embed") === "pane"
  if (!isPane) {
    const infoBtn = document.getElementById("info-open-btn") as HTMLButtonElement | null
    if (infoBtn && !infoBtn.disabled) {
      actions.push({
        kind: "action",
        label: "Open UI guide",
        detail: "Help · inspect cockpit sections and cards",
        keywords: "help guide info docs documentation",
        run: () => infoBtn.click(),
      })
    }
  } else {
    const fullAnchor = document.getElementById("open-full-link") as HTMLAnchorElement | null
    if (fullAnchor?.href) {
      actions.push({
        kind: "action",
        label: "Open full window",
        detail: "Pane · open in full browser tab",
        keywords: "open full window tab pane popout",
        run: () => window.open(fullAnchor.href, "_blank", "noopener,noreferrer"),
      })
    }
  }
  return actions
}
