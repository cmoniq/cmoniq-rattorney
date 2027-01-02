import { el } from "./element.js"

const SVG_NS = "http://www.w3.org/2000/svg"

export type StructureIconKind =
  | "attention"
  | "live"
  | "human"
  | "incident"
  | "conflict"
  | "blocked"
  | "ready"
  | "running"
  | "workers"
  | "queue"
  | "quota"
  | "chevron"
  | "speech"
  | "hold"

function svgNode(tag: string, attrs: Record<string, string>): Element {
  const node =
    typeof document.createElementNS === "function"
      ? document.createElementNS(SVG_NS, tag)
      : (document.createElement(tag) as unknown as Element)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}

/** Build a crisp 16x16 Ligne Claire line icon safe in both browsers and minimal stub DOMs. */
export function makeStructureIcon(kind: StructureIconKind): Element {
  const svg = svgNode("svg", {
    class: "lc-icon",
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    "stroke-width": "1.8",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": "true",
  })

  const add = (tag: string, attrs: Record<string, string>): void => {
    svg.appendChild(svgNode(tag, attrs))
  }

  switch (kind) {
    case "attention":
      add("polygon", { points: "5.2,2 10.8,2 14,5.2 14,10.8 10.8,14 5.2,14 2,10.8 2,5.2" })
      add("line", { x1: "8", y1: "5", x2: "8", y2: "8.6" })
      add("circle", { cx: "8", cy: "11.2", r: "0.75", fill: "currentColor" })
      break
    case "live":
      add("polyline", { points: "1.8,8.5 4.6,8.5 6.4,3.5 9.6,12.5 11.4,8.5 14.2,8.5" })
      break
    case "human":
      add("circle", { cx: "8", cy: "5.2", r: "2.4" })
      add("path", { d: "M3.2,13.6 C3.6,10.6 5.6,9.4 8,9.4 C10.4,9.4 12.4,10.6 12.8,13.6" })
      break
    case "incident":
      add("path", { d: "M8 2 13 4.2V8c0 3.2-2.1 5.2-5 6.2C5.1 13.2 3 11.2 3 8V4.2Z" })
      add("line", { x1: "8", y1: "5.4", x2: "8", y2: "8.6" })
      add("circle", { cx: "8", cy: "10.9", r: "0.7", fill: "currentColor" })
      break
    case "conflict":
      add("path", { d: "M3 5.5h8.5M9 3l2.5 2.5L9 8" })
      add("path", { d: "M13 10.5H4.5M7 8l-2.5 2.5L7 13" })
      break
    case "blocked":
      add("circle", { cx: "8", cy: "8", r: "5.8" })
      add("line", { x1: "4.2", y1: "4.2", x2: "11.8", y2: "11.8" })
      break
    case "ready":
      add("polygon", { points: "4.5,3 13,8 4.5,13" })
      break
    case "running":
      add("polygon", { points: "9,1.8 3.2,9 8,9 7,14.2 12.8,7 8,7" })
      break
    case "workers":
      add("rect", { x: "2.2", y: "2.6", width: "11.6", height: "4.2", rx: "1" })
      add("rect", { x: "2.2", y: "9.2", width: "11.6", height: "4.2", rx: "1" })
      add("circle", { cx: "4.8", cy: "4.7", r: "0.7", fill: "currentColor" })
      add("circle", { cx: "4.8", cy: "11.3", r: "0.7", fill: "currentColor" })
      break
    case "queue":
      add("polygon", { points: "8,2.2 14,5.5 8,8.8 2,5.5" })
      add("polyline", { points: "2,8.8 8,12.1 14,8.8" })
      add("polyline", { points: "2,11.6 8,14.6 14,11.6" })
      break
    case "quota":
      add("path", { d: "M3 11.8A5.8 5.8 0 1 1 13 11.8" })
      add("line", { x1: "8", y1: "9.4", x2: "11.2", y2: "6.2" })
      add("circle", { cx: "8", cy: "9.6", r: "1", fill: "currentColor" })
      break
    case "chevron":
      add("polyline", { points: "6,3.5 10.5,8 6,12.5" })
      break
    case "speech":
      add("path", { d: "M3 4.5A2.5 2.5 0 0 1 5.5 2h5A2.5 2.5 0 0 1 13 4.5v4A2.5 2.5 0 0 1 10.5 11H6.5L3.5 13.5V11A2.5 2.5 0 0 1 3 8.5Z" })
      break
    case "hold":
      add("circle", { cx: "8", cy: "8", r: "5.5" })
      add("path", { d: "M6.5 6v4M9.5 6v4" })
      break
  }
  return svg
}

/** Build the seamless curved Ligne Claire comic speech-balloon tail SVG (`lc-rat-speech-tail`). */
export function makeSpeechTailSvg(): Element {
  const svg = svgNode("svg", {
    class: "lc-rat-speech-tail",
    viewBox: "0 0 22 14",
    "aria-hidden": "true",
  })
  svg.appendChild(
    svgNode("path", {
      class: "lc-rat-speech-tail-fill",
      d: "M 0 -1.5 L 22 -1.5 L 22 1 C 16.5 1 11.2 9.5 3.2 12.2 C 5.2 4.5 3.5 1 0 1 Z",
    }),
  )
  svg.appendChild(
    svgNode("path", {
      class: "lc-rat-speech-tail-stroke",
      d: "M -0.5 1 L 0 1 C 3.5 1 5.2 4.5 3.2 12.2 C 11.2 9.5 16.5 1 22 1 L 22.5 1",
    }),
  )
  return svg
}

export interface ZoneHeadSpec {
  readonly icon: StructureIconKind
  readonly title: string
  readonly headingTag?: "h2" | "h3"
  readonly count?: string | number
  readonly countTone?: string
  readonly caption?: string
  readonly extraLead?: readonly HTMLElement[]
  readonly actions?: readonly HTMLElement[]
}

/** Build a canonical `.lc-zone-head` with icon medallion, display title, count, terse caption, and right actions. */
export function makeZoneHead(spec: ZoneHeadSpec): HTMLElement {
  const head = el("header", "lc-zone-head")
  const lead = el("div", "lc-zone-lead")

  const mark = el("span", "lc-zone-mark")
  mark.setAttribute("aria-hidden", "true")
  mark.appendChild(makeStructureIcon(spec.icon))
  lead.appendChild(mark)

  lead.appendChild(el(spec.headingTag ?? "h2", "lc-zone-title", spec.title))

  if (spec.count !== undefined) {
    const countEl = el("span", "lc-count", String(spec.count))
    if (spec.countTone) countEl.dataset.tone = spec.countTone
    lead.appendChild(countEl)
  }

  if (spec.caption) {
    lead.appendChild(el("span", "lc-zone-caption", spec.caption))
  }

  for (const extra of spec.extraLead ?? []) {
    lead.appendChild(extra)
  }
  head.appendChild(lead)

  if (spec.actions && spec.actions.length > 0) {
    const actionsEl = el("div", "lc-zone-actions")
    for (const act of spec.actions) actionsEl.appendChild(act)
    head.appendChild(actionsEl)
  }

  return head
}
