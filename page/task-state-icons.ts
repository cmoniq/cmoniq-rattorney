import type { TaskVisualState } from "./task-state-presentation.js"

const SVG_NS = "http://www.w3.org/2000/svg"

function svgEl(tag: string, attrs: Record<string, string>): Element {
  const node =
    typeof document.createElementNS === "function"
      ? document.createElementNS(SVG_NS, tag)
      : (document.createElement(tag) as unknown as Element)
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v)
  return node
}

/**
 * Build a crisp 16x16 Ligne Claire line SVG icon uniquely identifying each of the 12 canonical
 * task states so state reads immediately from form even without color.
 */
export function makeTaskStateIcon(state: TaskVisualState): Element {
  const svg = svgEl("svg", {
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
    svg.appendChild(svgEl(tag, attrs))
  }

  switch (state) {
    case "needs-human":
      add("circle", { cx: "8", cy: "5", r: "2.4" })
      add("path", { d: "M3.2 13.6c.5-2.8 2.4-4 4.8-4s4.3 1.2 4.8 4" })
      break
    case "blocked":
      add("circle", { cx: "8", cy: "8", r: "5.8" })
      add("line", { x1: "4.2", y1: "4.2", x2: "11.8", y2: "11.8" })
      break
    case "vetoed":
      add("rect", { x: "3.4", y: "7.2", width: "9.2", height: "6.6", rx: "1.3" })
      add("path", { d: "M5.4 7.2V5.2a2.6 2.6 0 0 1 5.2 0v2" })
      add("circle", { cx: "8", cy: "10.5", r: "0.75", fill: "currentColor" })
      break
    case "ongoing":
      add("polyline", { points: "3.5,3.8 7.8,8 3.5,12.2" })
      add("polyline", { points: "8.2,3.8 12.5,8 8.2,12.2" })
      break
    case "stale-lease":
      add("circle", { cx: "8", cy: "8", r: "5.8" })
      add("path", { d: "M8 4.8v3.4l2.2 1.4" })
      add("circle", { cx: "12.6", cy: "3.4", r: "1.1", fill: "currentColor" })
      break
    case "open":
      add("polygon", { points: "4.6,3.2 13,8 4.6,12.8" })
      break
    case "waiting":
      add("path", { d: "M4 2.5h8M4 13.5h8" })
      add("path", { d: "M5 2.5v2.2L8 8l-3 3.3v2.2M11 2.5v2.2L8 8l3 3.3v2.2" })
      break
    case "backlog":
      add("path", { d: "M2.5 9.4h3.2l1 2h2.6l1-2h3.2v3.6h-11Z" })
      add("path", { d: "M4.4 6h7.2M5.6 3.4h4.8" })
      break
    case "resolved":
      add("circle", { cx: "8", cy: "8", r: "5.8" })
      add("polyline", { points: "5.2,8.2 7.2,10.2 11,6.2" })
      break
    case "declined":
      add("circle", { cx: "8", cy: "8", r: "5.8" })
      add("path", { d: "M5.5 5.5 10.5 10.5M10.5 5.5 5.5 10.5" })
      break
    case "dropped":
      add("circle", { cx: "8", cy: "8", r: "5.8" })
      add("line", { x1: "5", y1: "8", x2: "11", y2: "8" })
      break
    case "superseded":
      add("path", { d: "M4 4.2v4.1a3 3 0 0 0 3 3h5.4" })
      add("polyline", { points: "9.8,8.7 12.4,11.3 9.8,13.9" })
      break
  }
  return svg
}
