import { el, makeMetaChip } from "./element.js"
import type { SiblingCockpits } from "./types.js"

function safeHttpBase(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().replace(/\/+$/, "")
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return undefined
  return trimmed
}

/** Build a Rizzstructions Studio `#session=<id>` deep-link URL when Studio is registered. */
export function sessionStudioUrl(cockpits: SiblingCockpits | undefined, sessionId: string | undefined): string | undefined {
  const base = safeHttpBase(cockpits?.rizzstructions)
  if (!base || !sessionId) return undefined
  return `${base}/#session=${encodeURIComponent(sessionId)}`
}

/** Build a Rizzstructions Studio `#target=<project>` deep-link URL when Studio is registered. */
export function targetStudioUrl(cockpits: SiblingCockpits | undefined, projectId: string | undefined): string | undefined {
  const base = safeHttpBase(cockpits?.rizzstructions)
  if (!base || !projectId) return undefined
  return `${base}/#target=${encodeURIComponent(projectId)}`
}

/** Build a Rizzstructions Studio `#domain=<id>` deep-link URL when Studio is registered. */
export function domainStudioUrl(cockpits: SiblingCockpits | undefined, domainId: string | undefined): string | undefined {
  const base = safeHttpBase(cockpits?.rizzstructions)
  if (!base || !domainId) return undefined
  return `${base}/#domain=${encodeURIComponent(domainId)}`
}

/** Build a Reqcoon Cockpit `#project=<p>&node=<id>` deep-link URL when Reqcoon is registered. */
export function requirementReqcoonUrl(
  cockpits: SiblingCockpits | undefined,
  projectId: string | undefined,
  nodeId: string | undefined,
): string | undefined {
  const base = safeHttpBase(cockpits?.reqcoon)
  if (!base || !nodeId) return undefined
  const params = new URLSearchParams()
  if (projectId) params.set("project", projectId)
  params.set("node", nodeId)
  return `${base}/#${params.toString()}`
}

/** Build a Reqcoon Cockpit `#project=<p>` deep-link URL when Reqcoon is registered. */
export function projectReqcoonUrl(cockpits: SiblingCockpits | undefined, projectId: string | undefined): string | undefined {
  const base = safeHttpBase(cockpits?.reqcoon)
  if (!base || !projectId) return undefined
  return `${base}/#project=${encodeURIComponent(projectId)}`
}

/** Create a canonical external link (`lc-docs-link`) opening in a new tab with safe `rel`. */
export function makeCockpitLink(href: string, label: string, title?: string): HTMLAnchorElement {
  const a = el("a", "lc-docs-link", label)
  a.href = href
  a.target = "_blank"
  a.rel = "noopener noreferrer"
  if (title) a.title = title
  return a
}

/** Create a linked requirement badge (or plain badge when Reqcoon is not registered). */
export function makeRequirementBadge(
  cockpits: SiblingCockpits | undefined,
  project: string,
  kind: "prq" | "uc" | "srq",
  id: string,
): HTMLElement {
  const href = requirementReqcoonUrl(cockpits, project, id)
  if (!href) {
    const span = el("span", "lc-kind-badge is-quiet", id)
    span.dataset.kind = kind
    return span
  }
  const a = el("a", "lc-kind-badge is-quiet", id)
  a.dataset.kind = kind
  a.href = href
  a.target = "_blank"
  a.rel = "noopener noreferrer"
  a.title = `Open ${id} (${project}) in Reqcoon Cockpit`
  return a
}

/** Create an ability chip that deep-links `domain:<id>` directly into Rizzstructions Studio. */
export function makeAbilityChip(cockpits: SiblingCockpits | undefined, ability: string): HTMLElement {
  if (ability.startsWith("domain:")) {
    const domainId = ability.slice("domain:".length)
    const href = domainStudioUrl(cockpits, domainId)
    if (href) {
      const a = el("a", "lc-meta-chip", ability)
      a.href = href
      a.target = "_blank"
      a.rel = "noopener noreferrer"
      a.title = `Open craft domain ${domainId} in Rizzstructions Studio`
      return a
    }
  }
  return makeMetaChip(ability)
}

/** Create a session badge that deep-links to Rizzstructions Studio when registered. */
export function makeSessionBadge(cockpits: SiblingCockpits | undefined, sessionId: string): HTMLElement {
  const shortId = sessionId.length > 18 ? `${sessionId.slice(0, 16)}…` : sessionId
  const href = sessionStudioUrl(cockpits, sessionId)
  if (href) {
    const a = el("a", "lc-meta-chip lc-mono")
    a.dataset.tone = "open"
    a.href = href
    a.target = "_blank"
    a.rel = "noopener noreferrer"
    a.title = `Open session ${sessionId} in Rizzstructions Studio`
    a.appendChild(el("strong", "", "Session"))
    a.appendChild(document.createTextNode(shortId))
    return a
  }
  const chip = makeMetaChip(shortId, "open", "Session")
  chip.title = sessionId
  return chip
}
