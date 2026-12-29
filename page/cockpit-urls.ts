import { el, makeMetaChip } from "./element.js"
import { readActiveTheme, type Theme } from "./theme.js"
import type { SiblingCockpits } from "./types.js"

const EMBED_PANE_VALUE = "pane"

function safeHttpBase(raw: string | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim().replace(/\/+$/, "")
  if (!trimmed.startsWith("http://") && !trimmed.startsWith("https://")) return undefined
  return trimmed
}

/** Return true when the page is running inside an IDE browser side-pane (`?embed=pane`). */
export function isEmbeddedPane(search?: string): boolean {
  const raw = search ?? (typeof window !== "undefined" ? window.location.search : "")
  return new URLSearchParams(raw).get("embed") === EMBED_PANE_VALUE
}

/** Propagate `?embed=pane` onto sibling cockpit HTTP(S) URLs when currently embedded. */
export function propagateEmbedPane(href: string, embedded: boolean = isEmbeddedPane()): string {
  if (!embedded) return href
  try {
    const parsed = new URL(href)
    if (!parsed.searchParams.has("embed")) parsed.searchParams.set("embed", EMBED_PANE_VALUE)
    return parsed.toString()
  } catch {
    return href
  }
}

/** Propagate `?embed=pane` and the active Light/Dark `?theme=` onto sibling cockpit HTTP(S) URLs. */
export function propagateCockpitParams(
  href: string,
  embedded: boolean = isEmbeddedPane(),
  theme: Theme = readActiveTheme(),
): string {
  try {
    const parsed = new URL(href)
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return href
    if (embedded && !parsed.searchParams.has("embed")) parsed.searchParams.set("embed", EMBED_PANE_VALUE)
    parsed.searchParams.set("theme", theme)
    return parsed.toString()
  } catch {
    return href
  }
}

/** Navigate sibling links in-place (`_self`) when embedded in an IDE side-pane, or `_blank` in full browser mode. */
export function applyCockpitLinkTarget(anchor: HTMLAnchorElement, embedded: boolean = isEmbeddedPane()): void {
  if (embedded) {
    anchor.target = "_self"
    anchor.removeAttribute("rel")
  } else {
    anchor.target = "_blank"
    anchor.rel = "noopener noreferrer"
  }
}

/** Build a Rizzstructions Studio `#session=<id>` deep-link URL when Studio is registered. */
export function sessionStudioUrl(
  cockpits: SiblingCockpits | undefined,
  sessionId: string | undefined,
  embedded: boolean = isEmbeddedPane(),
): string | undefined {
  const base = safeHttpBase(cockpits?.rizzstructions)
  if (!base || !sessionId) return undefined
  return propagateEmbedPane(`${base}/#session=${encodeURIComponent(sessionId)}`, embedded)
}

/** Build a Rizzstructions Studio `#target=<project>` deep-link URL when Studio is registered. */
export function targetStudioUrl(
  cockpits: SiblingCockpits | undefined,
  projectId: string | undefined,
  embedded: boolean = isEmbeddedPane(),
): string | undefined {
  const base = safeHttpBase(cockpits?.rizzstructions)
  if (!base || !projectId) return undefined
  return propagateEmbedPane(`${base}/#target=${encodeURIComponent(projectId)}`, embedded)
}

/** Build a Rizzstructions Studio `#domain=<id>` deep-link URL when Studio is registered. */
export function domainStudioUrl(
  cockpits: SiblingCockpits | undefined,
  domainId: string | undefined,
  embedded: boolean = isEmbeddedPane(),
): string | undefined {
  const base = safeHttpBase(cockpits?.rizzstructions)
  if (!base || !domainId) return undefined
  return propagateEmbedPane(`${base}/#domain=${encodeURIComponent(domainId)}`, embedded)
}

/** Build a Reqcoon Cockpit `#project=<p>&node=<id>` deep-link URL when Reqcoon is registered. */
export function requirementReqcoonUrl(
  cockpits: SiblingCockpits | undefined,
  projectId: string | undefined,
  nodeId: string | undefined,
  embedded: boolean = isEmbeddedPane(),
): string | undefined {
  const base = safeHttpBase(cockpits?.reqcoon)
  if (!base || !nodeId) return undefined
  const params = new URLSearchParams()
  if (projectId) params.set("project", projectId)
  params.set("node", nodeId)
  return propagateEmbedPane(`${base}/#${params.toString()}`, embedded)
}

/** Build a Reqcoon Cockpit `#project=<p>` deep-link URL when Reqcoon is registered. */
export function projectReqcoonUrl(
  cockpits: SiblingCockpits | undefined,
  projectId: string | undefined,
  embedded: boolean = isEmbeddedPane(),
): string | undefined {
  const base = safeHttpBase(cockpits?.reqcoon)
  if (!base || !projectId) return undefined
  return propagateEmbedPane(`${base}/#project=${encodeURIComponent(projectId)}`, embedded)
}

/** Create a canonical sibling link (`lc-docs-link`) respecting `?embed=pane` in-place navigation and active theme. */
export function makeCockpitLink(href: string, label: string, title?: string, embedded: boolean = isEmbeddedPane()): HTMLAnchorElement {
  const a = el("a", "lc-docs-link", label)
  a.href = propagateCockpitParams(href, embedded)
  a.dataset.cockpitLink = "1"
  applyCockpitLinkTarget(a, embedded)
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
  const embedded = isEmbeddedPane()
  const href = requirementReqcoonUrl(cockpits, project, id, embedded)
  if (!href) {
    const span = el("span", "lc-kind-badge is-quiet", id)
    span.dataset.kind = kind
    return span
  }
  const a = el("a", "lc-kind-badge is-quiet", id)
  a.dataset.kind = kind
  a.href = propagateCockpitParams(href, embedded)
  a.dataset.cockpitLink = "1"
  applyCockpitLinkTarget(a, embedded)
  a.title = `Open ${id} (${project}) in Reqcoon Cockpit`
  return a
}

/** Create an ability chip that deep-links `domain:<id>` directly into Rizzstructions Studio. */
export function makeAbilityChip(cockpits: SiblingCockpits | undefined, ability: string): HTMLElement {
  if (ability.startsWith("domain:")) {
    const domainId = ability.slice("domain:".length)
    const embedded = isEmbeddedPane()
    const href = domainStudioUrl(cockpits, domainId, embedded)
    if (href) {
      const a = el("a", "lc-meta-chip", ability)
      a.href = propagateCockpitParams(href, embedded)
      a.dataset.cockpitLink = "1"
      applyCockpitLinkTarget(a, embedded)
      a.title = `Open craft domain ${domainId} in Rizzstructions Studio`
      return a
    }
  }
  return makeMetaChip(ability)
}

/** Create a session badge that deep-links to Rizzstructions Studio when registered. */
export function makeSessionBadge(cockpits: SiblingCockpits | undefined, sessionId: string): HTMLElement {
  const shortId = sessionId.length > 18 ? `${sessionId.slice(0, 16)}…` : sessionId
  const embedded = isEmbeddedPane()
  const href = sessionStudioUrl(cockpits, sessionId, embedded)
  if (href) {
    const a = el("a", "lc-meta-chip lc-mono")
    a.dataset.tone = "open"
    a.href = propagateCockpitParams(href, embedded)
    a.dataset.cockpitLink = "1"
    applyCockpitLinkTarget(a, embedded)
    a.title = `Open session ${sessionId} in Rizzstructions Studio`
    a.appendChild(el("strong", "", "Session"))
    a.appendChild(el("span", "", shortId))
    return a
  }
  const chip = makeMetaChip(shortId, "open", "Session")
  chip.title = sessionId
  return chip
}
