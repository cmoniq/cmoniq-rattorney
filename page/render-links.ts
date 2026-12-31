import { el, formatRelativeTime, formatTimestamp, makeTelemetryTag } from "./element.js"
import { makeDrawerSection } from "./render-drawer-sections.js"
import type { TaskLink, TaskLinkKind, TaskLinkState } from "./types.js"

const DEFAULT_MAX_INLINE_LINKS = 3

/** Strictly allow only `http://` and `https://` URLs on rendered external links (`SRQ-RAT-231`). */
export function isSafeExternalUrl(raw: string | undefined): raw is string {
  if (!raw) return false
  const trimmed = raw.trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname.length > 0
  } catch {
    return false
  }
}

/** Concise kind label displayed on task external link chips. */
export function labelForLinkKind(kind: TaskLinkKind): string {
  switch (kind) {
    case "pr":
      return "PR"
    case "review":
      return "Review"
    case "ci":
      return "CI"
    case "doc":
      return "Doc"
    default:
      return "Link"
  }
}

/** Map link state to semantic Ligne Claire chip tone. */
export function toneForLinkState(state: TaskLinkState | undefined): string | undefined {
  switch (state) {
    case "approved":
    case "merged":
      return "good"
    case "failed":
      return "bad"
    case "pending":
      return "warn"
    case "open":
      return "open"
    default:
      return undefined
  }
}

/** Map link state to a canonical telemetry tag class for the Task Detail Drawer. */
function telemetryClassForLinkState(state: TaskLinkState): string {
  switch (state) {
    case "approved":
    case "merged":
      return "st-aligned"
    case "failed":
      return "st-drifted"
    case "pending":
      return "st-stale"
    case "open":
      return "st-unimplemented"
    default:
      return "st-quiet"
  }
}

function hostHintForUrl(raw: string): string {
  try {
    return new URL(raw).host
  } catch {
    return raw
  }
}

/** Create one safe clickable external task link chip (`<a class="lc-meta-chip">`). */
export function makeTaskLinkChip(link: TaskLink, stopPropagation = false): HTMLAnchorElement | undefined {
  if (!isSafeExternalUrl(link.url)) return undefined
  const anchor = el("a", "lc-meta-chip task-link-chip")
  anchor.href = link.url.trim()
  anchor.target = "_blank"
  anchor.rel = "noopener noreferrer"
  anchor.dataset.linkKey = link.key
  anchor.dataset.linkKind = link.kind
  const tone = toneForLinkState(link.state)
  if (tone) anchor.dataset.tone = tone
  const stateSuffix = link.state ? ` · ${link.state}` : ""
  anchor.title = `${labelForLinkKind(link.kind)}: ${link.label}${stateSuffix} (${link.url})`
  anchor.appendChild(el("strong", "", labelForLinkKind(link.kind)))
  anchor.appendChild(el("span", "", `${link.label}${stateSuffix}`))
  if (stopPropagation) {
    anchor.addEventListener("click", (event) => event.stopPropagation())
    anchor.addEventListener("keydown", (event) => {
      if (event.key === "Enter" || event.key === " ") event.stopPropagation()
    })
  }
  return anchor
}

/**
 * Render up to `maxInline` clickable external task link chips (default 3) with a `+N` overflow cue.
 * Returns `undefined` when no safe `http(s)` links are present.
 */
export function renderTaskLinkChipsRow(
  links: readonly TaskLink[] | undefined,
  options: {
    readonly maxInline?: number
    readonly stopPropagation?: boolean
    readonly onShowMore?: () => void
  } = {},
): HTMLDivElement | undefined {
  if (!links || links.length === 0) return undefined
  const safeLinks = links.filter((link) => isSafeExternalUrl(link.url))
  if (safeLinks.length === 0) return undefined

  const maxInline = options.maxInline ?? DEFAULT_MAX_INLINE_LINKS
  const row = el("div", "chip-row task-links-row")
  for (const link of safeLinks.slice(0, maxInline)) {
    const chip = makeTaskLinkChip(link, options.stopPropagation)
    if (chip) row.appendChild(chip)
  }
  const overflow = safeLinks.length - maxInline
  if (overflow > 0) {
    if (options.onShowMore) {
      const moreBtn = el("button", "lc-text-button lc-small-print", `+${overflow} more`)
      moreBtn.type = "button"
      moreBtn.addEventListener("click", (event) => {
        if (options.stopPropagation) event.stopPropagation()
        options.onShowMore?.()
      })
      row.appendChild(moreBtn)
    } else {
      row.appendChild(el("span", "lc-small-print", `+${overflow} more`))
    }
  }
  return row.childElementCount > 0 ? row : undefined
}

/** Render the dedicated `External Links` section inside the Task Detail Drawer (`SRQ-RAT-231`). */
export function renderExternalLinksDrawerSection(
  links: readonly TaskLink[] | undefined,
  nowMs: number,
): HTMLElement | undefined {
  if (!links || links.length === 0) return undefined
  const safeLinks = links.filter((link) => isSafeExternalUrl(link.url))
  if (safeLinks.length === 0) return undefined

  const { section, head } = makeDrawerSection("External Links")
  section.dataset.drawerSection = "external-links"
  head.appendChild(el("span", "lc-count", String(safeLinks.length)))

  const list = el("ul", "lc-row-list drawer-links-list")
  for (const link of safeLinks) {
    const li = el("li", "drawer-link-row")
    li.dataset.linkKey = link.key
    li.dataset.linkKind = link.kind

    const main = el("div", "drawer-link-main")
    const top = el("div", "chip-row")
    const kindBadge = el("span", "lc-kind-badge is-quiet", labelForLinkKind(link.kind))
    kindBadge.dataset.kind = link.kind === "doc" ? "doc" : link.kind === "ci" ? "impl" : "uc"
    top.appendChild(kindBadge)

    const anchor = el("a", "lc-docs-link drawer-link-anchor", link.label)
    anchor.href = link.url.trim()
    anchor.target = "_blank"
    anchor.rel = "noopener noreferrer"
    anchor.title = link.url
    top.appendChild(anchor)

    if (link.state) {
      top.appendChild(makeTelemetryTag(link.state, telemetryClassForLinkState(link.state)))
    }
    main.appendChild(top)

    const meta = el("div", "chip-row")
    meta.appendChild(el("span", "lc-mono lc-small-print", hostHintForUrl(link.url)))
    const timeEl = el("span", "lc-small-print", `updated ${formatRelativeTime(link.updatedAt, nowMs)}`)
    timeEl.title = formatTimestamp(link.updatedAt)
    meta.appendChild(timeEl)
    main.appendChild(meta)

    li.appendChild(main)
    list.appendChild(li)
  }

  section.appendChild(list)
  return section
}
