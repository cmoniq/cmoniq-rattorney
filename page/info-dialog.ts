/**
 * Self-documenting in-app Info Dialog (`lc-info-dialog` v1.4.0) controller for `rattorney`.
 *
 * Implements full project-rooted breadcrumbs, in-place drill-down with `Back`, Left live
 * specimen / Right explanation + clickable Parts split, two-way `data-part` hover-linking,
 * and Escape / scrim dismissal restoring focus to the triggering element.
 */
import { mk, RATTORNEY_FLAVORS, type RattorneyFlavor } from "./info-flavors.js"

export interface InfoDialogController {
  readonly open: (flavorId?: string) => void
  readonly close: () => void
  readonly isOpen: () => boolean
}

export function initInfoDialog(): InfoDialogController {
  const triggerBtn = document.getElementById("info-open-btn") as HTMLButtonElement | null
  const layer = document.getElementById("info-modal-layer")
  const scrim = document.getElementById("info-modal-scrim")
  const backBtn = document.getElementById("info-back-btn") as HTMLButtonElement | null
  const closeBtn = document.getElementById("info-close-btn") as HTMLButtonElement | null
  const crumbsNav = document.getElementById("info-breadcrumbs")
  const body = document.getElementById("info-dialog-body")

  if (!triggerBtn || !layer || !scrim || !backBtn || !closeBtn || !crumbsNav || !body) {
    return { open: () => {}, close: () => {}, isOpen: () => false }
  }

  let trail: string[] = ["rattorney.cockpit"]
  let lastTrigger: HTMLElement = triggerBtn

  const setLinkedHighlight = (partId: string | null): void => {
    for (const node of body.querySelectorAll(".is-linked-hover")) node.classList.remove("is-linked-hover")
    if (!partId) return
    for (const node of body.querySelectorAll(`[data-part="${partId}"], [data-drill-id="${partId}"]`)) {
      node.classList.add("is-linked-hover")
    }
  }

  const render = (): void => {
    const active = RATTORNEY_FLAVORS.get(trail[trail.length - 1] ?? "rattorney.cockpit")!
    backBtn.hidden = trail.length <= 1

    crumbsNav.replaceChildren()
    const rootCrumb = mk("button", { class: "lc-info-crumb", type: "button" }, [active.project])
    rootCrumb.addEventListener("click", () => {
      trail = ["rattorney.cockpit"]
      render()
    })
    crumbsNav.append(rootCrumb)

    trail.forEach((id, idx) => {
      const entry = RATTORNEY_FLAVORS.get(id)
      if (!entry) return
      crumbsNav.append(mk("span", { class: "lc-info-crumb-sep", "aria-hidden": "true" }, ["/"]))
      const isCurrent = idx === trail.length - 1
      const crumb = mk(
        "button",
        {
          class: isCurrent ? "lc-info-crumb is-current" : "lc-info-crumb",
          type: "button",
          ...(isCurrent ? { "aria-current": "page" } : {}),
        },
        [entry.name],
      )
      if (!isCurrent) {
        crumb.addEventListener("click", () => {
          trail = trail.slice(0, idx + 1)
          render()
        })
      }
      crumbsNav.append(crumb)
    })

    const specimenStage = mk("div", { class: "lc-specimen-stage lc-specimen-stage-large" }, [active.buildSpecimen()])
    for (const region of specimenStage.querySelectorAll<HTMLElement>("[data-part]")) {
      const partId = region.dataset.part
      if (!partId || !RATTORNEY_FLAVORS.has(partId)) continue
      region.addEventListener("mouseenter", () => setLinkedHighlight(partId))
      region.addEventListener("mouseleave", () => setLinkedHighlight(null))
      region.addEventListener("click", (evt) => {
        evt.stopPropagation()
        trail = [...trail, partId]
        render()
      })
    }

    const explainPane = mk("div", { class: "lc-info-explain-pane" }, [
      mk("div", { class: "lc-info-meta-row" }, [
        mk("span", { class: "lc-specimen-core" }, [active.coreComponent]),
        mk("span", { class: "lc-specimen-anchor" }, [active.anchor]),
      ]),
      mk("p", { class: "lc-info-prose" }, [active.explanation]),
    ])

    const children = (active.children ?? [])
      .map((id) => RATTORNEY_FLAVORS.get(id))
      .filter((x): x is RattorneyFlavor => Boolean(x))

    if (children.length > 0) {
      explainPane.append(mk("h3", { class: "lc-parts-heading" }, [`Parts inside ${active.name}`]))
      const list = mk("ul", { class: "lc-parts-list" })
      for (const child of children) {
        const mini = (child.buildMini ?? child.buildSpecimen)()
        const link = mk("button", { class: "lc-part-link", type: "button", "data-drill-id": child.id }, [
          mk("span", { class: "lc-part-mini", "aria-hidden": "true" }, [mini]),
          mk("span", { class: "lc-part-copy" }, [
            mk("span", { class: "lc-part-head" }, [
              mk("span", { class: "lc-part-name" }, [child.name]),
              mk("span", { class: "lc-specimen-core" }, [child.coreComponent]),
            ]),
            mk("span", { class: "lc-part-role" }, [child.summary]),
          ]),
          mk("span", { class: "lc-part-go", "aria-hidden": "true" }, ["›"]),
        ])
        link.addEventListener("mouseenter", () => setLinkedHighlight(child.id))
        link.addEventListener("mouseleave", () => setLinkedHighlight(null))
        link.addEventListener("focus", () => setLinkedHighlight(child.id))
        link.addEventListener("blur", () => setLinkedHighlight(null))
        link.addEventListener("click", () => {
          trail = [...trail, child.id]
          render()
        })
        list.append(mk("li", {}, [link]))
      }
      explainPane.append(list)
    }

    body.replaceChildren(
      mk("div", { class: "lc-info-split" }, [
        mk("div", { class: "lc-info-specimen-pane" }, [
          specimenStage,
          mk("p", { class: "lc-specimen-hint" }, [
            children.length > 0
              ? "Hover or click a part in the preview or list to inspect it."
              : "Live Ligne Claire component rendered with production tokens.",
          ]),
        ]),
        explainPane,
      ]),
    )
  }

  const close = (): void => {
    layer.hidden = true
    triggerBtn.setAttribute("aria-expanded", "false")
    lastTrigger.focus()
  }

  const open = (flavorId = "rattorney.cockpit"): void => {
    if (document.activeElement instanceof HTMLElement) lastTrigger = document.activeElement
    trail = flavorId === "rattorney.cockpit" ? ["rattorney.cockpit"] : ["rattorney.cockpit", flavorId]
    render()
    layer.hidden = false
    triggerBtn.setAttribute("aria-expanded", "true")
    closeBtn.focus()
  }

  backBtn.addEventListener("click", () => {
    if (trail.length > 1) {
      trail = trail.slice(0, -1)
      render()
    }
  })
  closeBtn.addEventListener("click", close)
  scrim.addEventListener("click", close)
  triggerBtn.addEventListener("click", () => open("rattorney.cockpit"))

  return { open, close, isOpen: () => !layer.hidden }
}
