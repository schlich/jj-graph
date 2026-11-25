import { describe, expect, test } from "bun:test"
import { edgePath, FIT, GUTTER, LANE, LEFT, NARROW, PAD, place, ROW, STUB, type Placeable } from "./dag"

const id = (n: number) => String(n).padStart(40, "0")
const rev = (n: number, parents: number[], immutable = false): Placeable => ({
  id: id(n),
  immutable,
  edges: parents.map((p) => ({ to: id(p), parent: id(p), indirect: false })),
})

/** The point a path ends at, walking its M, V and C commands. */
function end(d: string) {
  let x = 0
  let y = 0
  for (const [, command, args] of d.matchAll(/([MVC])([^MVC]*)/g)) {
    const n = args.trim().split(/[ ,]+/).map(Number)
    if (command === "V") y = n[0]
    else [x, y] = n.slice(-2)
  }
  return { x, y }
}

describe("place", () => {
  test("a stack is one lane of rows sized by what can be rewritten", () => {
    const p = place([rev(3, [2]), rev(2, [1]), rev(1, [0], true), rev(0, [], true)])
    expect(p.lanes).toBe(1)
    expect([...p.nodes.values()].map((n) => n.x)).toEqual([LEFT, LEFT, LEFT, LEFT])
    expect([...p.nodes.values()].map((n) => n.height)).toEqual([ROW.mutable, ROW.mutable, ROW.immutable, ROW.immutable])
    expect(p.nodes.get(id(3))!.y).toBe(PAD + ROW.mutable / 2)
    expect(p.nodes.get(id(1))!.top).toBe(PAD + 2 * ROW.mutable)
    expect(p.height).toBe(2 * PAD + 2 * ROW.mutable + 2 * ROW.immutable)
    expect(p.text).toBe(LEFT + GUTTER)
    // Straight down, child to parent.
    expect(p.edges[0].d).toBe(`M${LEFT},${PAD + ROW.mutable / 2}V${PAD + ROW.mutable * 1.5}`)
  })

  test("immutable pairs are the trunk; a parent outside the revset is a short trail", () => {
    const p = place([rev(2, [1]), { ...rev(1, [], true), edges: [{ to: null, parent: id(9), indirect: true }] }])
    const stub = p.edges.find((edge) => edge.from === id(1))!
    expect(stub.kind).toBe("stub")
    expect(stub.to).toBeNull()
    const at = p.nodes.get(id(1))!
    expect(stub.d).toBe(`M${at.x},${at.y}V${at.y + STUB}`)
    const trunk = place([rev(2, [1], true), rev(1, [], true)])
    expect(trunk.edges[0].trunk).toBe(true)
    expect(p.edges.find((edge) => edge.from === id(2))!.trunk).toBe(false)
  })

  test("a merge's second parent leaves in a curve and runs down its own lane", () => {
    const p = place([rev(4, [2, 3]), rev(2, [1]), rev(3, [1]), rev(1, [])])
    expect(p.lanes).toBe(2)
    expect(p.text).toBe(LEFT + LANE + GUTTER)
    const second = p.edges.find((edge) => edge.from === id(4) && edge.to === id(3))!
    expect(second.d).toContain("C")
    const merge = p.nodes.get(id(4))!
    const parent = p.nodes.get(id(3))!
    expect(second.d.startsWith(`M${merge.x},${merge.y}`)).toBe(true)
    expect(end(second.d)).toEqual({ x: parent.x, y: parent.y })
    // Every edge ends on its parent's node.
    for (const edge of p.edges) {
      const to = p.nodes.get(edge.to!)!
      expect(end(edge.d)).toEqual({ x: to.x, y: to.y })
    }
  })

  test("a wide graph packs its lanes closer instead of pushing the text away", () => {
    // An octopus merge of ten arms keeps ten lanes open at once.
    const arms = Array.from({ length: 10 }, (_, i) => rev(i + 1, [0]))
    const p = place([rev(99, arms.map((_, i) => i + 1)), ...arms, rev(0, [])])
    expect(p.lanes).toBe(10)
    expect(p.lane).toBeLessThan(LANE)
    expect(p.lane).toBeGreaterThanOrEqual(NARROW)
    expect(p.text).toBeCloseTo(LEFT + LANE * (FIT - 1) + GUTTER, 5)
  })
})

describe("edge paths", () => {
  test("straight when nothing changes lanes", () => {
    expect(edgePath(16, 10, 16, 16, 90)).toBe("M16,10V90")
  })

  test("a lane change leaves vertically and arrives vertically", () => {
    const d = edgePath(16, 10, 32, 32, 90)
    // Leave into lane 32, then straight down to the parent.
    expect(d).toBe("M16,10C16,21 32,21 32,32V90")
    expect(edgePath(32, 10, 32, 16, 90)).toBe("M32,10V68C32,79 16,79 16,90")
  })

  test("both curves fit between rows that are close together", () => {
    const d = edgePath(16, 0, 32, 48, 20)
    expect(end(d)).toEqual({ x: 48, y: 20 })
    expect(d).not.toContain("V")
  })
})
