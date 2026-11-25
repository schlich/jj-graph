// Where the desktop app draws the jj graph: each revision's row and node, and
// the path of every edge between them. Pure, and tested by dag.test.ts. The
// lanes are jj-graph's own web layout (layout.js), the shape `jj log` draws;
// this module sizes them for a side panel and draws the edges as curves.
//
// A change you can still rewrite gets a two-line row (its title, then its ids
// and state); immutable history gets one quiet line, so the rows say how much
// there is to read before any node is looked at. Lanes are evenly spaced and
// every text column starts at the same place, right of the widest lane.
import { layout } from "./layout.js"

/** A revision as the geometry needs it. */
export interface Placeable {
  readonly id: string
  readonly immutable: boolean
  readonly edges: readonly { readonly to: string | null; readonly parent: string; readonly indirect: boolean }[]
}

/** Row heights: two lines for a change you can rewrite, one for immutable history. */
export const ROW = { mutable: 44, immutable: 26 } as const
/** Space between lanes, while the graph is no wider than `FIT` lanes. */
export const LANE = 16
/** How many lanes fit at full spacing; wider graphs pack their lanes closer. */
export const FIT = 7
/** The narrowest lane spacing. */
export const NARROW = 9
/** The first lane's centre, from the left edge. */
export const LEFT = 16
/** Room above the first row and below the last. */
export const PAD = 6
/** From the last lane to the text column. */
export const GUTTER = 14
/** The vertical run an edge takes to change lanes. */
export const BEND = 22
/** How far an edge to a revision outside the revset reaches below its node. */
export const STUB = 15

export interface PlacedNode {
  readonly id: string
  readonly row: number
  readonly lane: number
  /** The node's centre. */
  readonly x: number
  readonly y: number
  /** The row's top edge and height. */
  readonly top: number
  readonly height: number
}

export type EdgeKind =
  /** Child to parent, both drawn. */
  | "direct"
  /** To a drawn ancestor, past revisions the revset hides. */
  | "indirect"
  /** To an ancestor outside the revset: a short trail off the node. */
  | "stub"

export interface PlacedEdge {
  readonly key: string
  readonly from: string
  readonly to: string | null
  readonly kind: EdgeKind
  /** Both ends are immutable: part of the bedrock under the work. */
  readonly trunk: boolean
  /** The SVG path, child to parent. */
  readonly d: string
}

export interface Placement {
  readonly nodes: ReadonlyMap<string, PlacedNode>
  readonly edges: readonly PlacedEdge[]
  readonly lanes: number
  /** Spacing between lanes. */
  readonly lane: number
  /** Where the text of every row starts. */
  readonly text: number
  readonly height: number
}

const round = (n: number) => Math.round(n * 100) / 100

/** A smooth step from one lane to another, leaving and arriving vertically. */
function step(xa: number, ya: number, xb: number, yb: number) {
  const mid = round((ya + yb) / 2)
  return `C${xa},${mid} ${xb},${mid} ${xb},${round(yb)}`
}

/**
 * An edge from a child at (x1, y1) to its parent at (x2, y2) that runs down lane
 * `xt` between them. It leaves the child into its lane right away, and joins the
 * parent's lane just above the parent, so long edges stay straight. A step
 * across more than one lane takes proportionally longer, so every curve has
 * about the same slope; when the rows are too close for both steps, both
 * shrink together.
 */
export function edgePath(x1: number, y1: number, xt: number, x2: number, y2: number, bend = BEND) {
  if (x1 === xt && xt === x2) return `M${x1},${round(y1)}V${round(y2)}`
  const runFor = (dx: number) => (dx === 0 ? 0 : bend + Math.max(0, Math.abs(dx) - LANE) * 0.5)
  let leave = runFor(xt - x1)
  let join = runFor(x2 - xt)
  const span = y2 - y1
  if (leave + join > span) {
    const fit = span / (leave + join)
    leave *= fit
    join *= fit
  }
  let d = `M${x1},${round(y1)}`
  if (leave > 0) d += step(x1, y1, xt, y1 + leave)
  if (join > 0) {
    if (y2 - join > y1 + leave) d += `V${round(y2 - join)}`
    d += step(xt, y2 - join, x2, y2)
  } else d += `V${round(y2)}`
  return d
}

/** Lay revisions out in the order given, which must list children before parents. */
export function place<T extends Placeable>(
  nodes: readonly T[],
  heightOf: (node: T) => number = (node) => (node.immutable ? ROW.immutable : ROW.mutable),
): Placement {
  const { pos, edges, lanes } = layout(
    nodes.map((node) => ({ id: node.id, edges: node.edges.map((edge) => ({ ...edge })) })),
    () => 1,
  )
  const lane = lanes <= FIT ? LANE : Math.max(NARROW, (LANE * (FIT - 1)) / (lanes - 1))
  const x = (index: number) => round(LEFT + index * lane)
  const placed = new Map<string, PlacedNode>()
  let top = PAD
  nodes.forEach((node, row) => {
    const height = heightOf(node)
    const at = pos.get(node.id)
    placed.set(node.id, { id: node.id, row, lane: at?.lane ?? 0, x: x(at?.lane ?? 0), y: top + height / 2, top, height })
    top += height
  })
  const immutable = new Map(nodes.map((node) => [node.id, node.immutable]))
  const drawn = edges.map((edge): PlacedEdge => {
    const child = placed.get(edge.from)!
    const parent = edge.to === null ? undefined : placed.get(edge.to)
    if (!parent) {
      return {
        key: edge.key,
        from: edge.from,
        to: null,
        kind: "stub",
        trunk: false,
        d: `M${child.x},${round(child.y)}V${round(child.y + STUB)}`,
      }
    }
    return {
      key: edge.key,
      from: edge.from,
      to: parent.id,
      kind: edge.indirect ? "indirect" : "direct",
      trunk: immutable.get(edge.from) === true && immutable.get(parent.id) === true,
      d: edgePath(child.x, child.y, x(edge.track), parent.x, parent.y),
    }
  })
  return {
    nodes: placed,
    edges: drawn,
    lanes,
    lane,
    text: round(LEFT + (lanes - 1) * lane + GUTTER),
    height: top + PAD,
  }
}
