import { describe, expect, test } from "bun:test"
import {
  ago,
  diagnosticRows,
  graphRows,
  lanes,
  order,
  planRows,
  planStatus,
  rowKey,
  summarize,
  summaryLines,
  type Node,
  type State,
} from "./model"

const id = (n: number) => String(n).repeat(40)
const change = (c: string) => c.repeat(32)

function node(n: number, c: string, parents: number[], extra: Partial<Node> = {}): Node {
  return {
    change: change(c),
    id: id(n),
    prefix: c,
    description: `rev ${n}\n`,
    author: "a",
    time: "2026-01-01T00:00:00Z",
    wc: false,
    conflict: false,
    divergent: false,
    empty: false,
    hidden: false,
    immutable: false,
    files: 1,
    paths: [`f${n}`],
    bookmarks: [],
    remotes: [],
    tags: [],
    workspaces: [],
    edges: parents.map((p) => ({ to: id(p), parent: id(p), indirect: false })),
    parents: parents.map(id),
    ...extra,
  }
}

function state(nodes: Node[], extra: Partial<State> = {}): State {
  return {
    repo: "/r",
    revset: "all()",
    defaultRevset: "all()",
    head: "f".repeat(128),
    viewing: null,
    truncated: false,
    nodes,
    ops: [],
    baseline: null,
    touched: [],
    rewound: false,
    jjr: {
      summary: { shape: "stack", status: "clean", mutableCount: nodes.length, conflictedCount: 0, divergentCount: 0 },
      diagnostics: [],
      verification: {},
    },
    dry: { active: false, base: null, stale: null, steps: [], redo: [] },
    ...extra,
  }
}

// Two arms on one base: 3 (@) and 2 are both children of 1.
const arms = [node(3, "m", [1], { wc: true }), node(2, "n", [1]), node(1, "o", [9]), node(9, "z", [], { immutable: true })]

describe("lanes", () => {
  test("a linear stack stays in one lane", () => {
    const lines = lanes([node(2, "m", [1]), node(1, "n", [])])
    expect(lines).toEqual([
      { before: "", after: "" },
      { before: "", after: "" },
    ])
  })

  test("a second arm takes a lane, and its line passes the first arm's rows", () => {
    const lines = lanes(arms)
    // 3 is first, in lane 0; 2 sits in lane 1 while 3's line to 1 runs down lane 0.
    expect(lines[0].before).toBe("")
    expect(lines[1].before).toBe("│ ")
    expect(lines[2].before).toBe("")
  })
})

describe("summary", () => {
  test("names the working copy and reads an open plan as busy", () => {
    const s = summarize(
      state(arms, {
        dry: { active: true, base: "b", stale: null, steps: [{ label: "jj rebase -s m -o n", output: "" }], redo: [] },
      }),
    )
    expect(s.workingCopy?.title).toBe("rev 3")
    expect(s.plan.steps).toEqual(["jj rebase -s m -o n"])
    expect(s.tone).toBe("busy")
    const lines = summaryLines(s)
    expect(lines.map((l) => l.key)).toEqual(["wc", "stack", "plan", "jjr"])
    expect(lines[2].text).toContain("1 step")
  })

  test("a stale plan warns and a conflict is an error", () => {
    expect(
      summarize(state(arms, { dry: { active: true, base: "b", stale: "step 1 no longer applies", steps: [], redo: [] } }))
        .tone,
    ).toBe("warn")
    expect(summarize(state([node(1, "m", [], { wc: true, conflict: true })])).tone).toBe("error")
  })
})

describe("rows", () => {
  test("the graph marks what the plan edited, what followed, and what it created", () => {
    const s = state(arms, {
      touched: [change("m")],
      baseline: { [change("m")]: id(7), [change("n")]: id(8), [change("o")]: id(1), [change("z")]: id(9) },
    })
    const rows = graphRows(s)
    expect(rows[0].glyph).toBe("@")
    expect(rows[0].detail).toContain("edited by plan")
    expect(rows[0].tone).toBe("busy")
    expect(rows[1].detail).toContain("auto-rebased")
    expect(rows[3].glyph).toBe("◆")
    expect(rows[0].lines[0]).toBe(`change ${change("m")}`)
    expect(graphRows(state(arms, { baseline: {} }))[0].detail).toContain("new")
  })

  test("the plan lists a stale step first and redo steps last", () => {
    const rows = planRows(
      state(arms, {
        dry: { active: true, base: "b", stale: "gone", steps: [{ label: "jj new", output: "Created" }], redo: ["jj abandon"] },
      }),
    )
    expect(rows.map((r) => r.key)).toEqual(["stale", "step-0", "redo-0"])
    expect(rows[1].lines).toContain("Created")
  })

  test("a diagnostic copies its fix", () => {
    const rows = diagnosticRows(
      state(arms, {
        jjr: {
          summary: { shape: "stack", status: "attention", mutableCount: 3, conflictedCount: 0, divergentCount: 0 },
          diagnostics: [{ code: "DEEP_STACK", severity: "warning", message: "deep", suggestedCommand: "jj squash" }],
          verification: {},
        },
      }),
    )
    expect(rows[0].tone).toBe("warn")
    expect(rows[0].copy).toBe("jj squash")
  })
})

describe("order", () => {
  const prefixes = (nodes: readonly Node[]) => nodes.map((n) => n.prefix)

  test("keeps each branch together, first parents straight down", () => {
    // Newest first interleaves two branches made in turns.
    const nodes = [node(4, "p", [2]), node(3, "q", [1]), node(2, "r", [0]), node(1, "s", [0]), node(0, "t", [])]
    expect(prefixes(order(nodes))).toEqual(["p", "r", "q", "s", "t"])
  })

  test("draws the working copy's branch first", () => {
    const nodes = [node(3, "x", [1]), node(2, "w", [1], { wc: true }), node(1, "b", [])]
    expect(prefixes(order(nodes))).toEqual(["w", "x", "b"])
  })

  test("puts the changes above the working copy first when it has any", () => {
    // @ was edited back down its stack: its child heads the branch.
    const nodes = [node(4, "o", [1]), node(3, "c", [2]), node(2, "w", [1], { wc: true }), node(1, "b", [])]
    expect(prefixes(order(nodes))).toEqual(["c", "w", "o", "b"])
  })

  test("a merge walks its first parent's line before its second", () => {
    const nodes = [node(5, "m", [3, 4]), node(4, "y", [1]), node(3, "x", [1]), node(1, "b", [])]
    expect(prefixes(order(nodes))).toEqual(["m", "x", "y", "b"])
  })

  test("on any DAG: every revision once, each above its parents, the working copy's branch first", () => {
    let seed = 7
    const random = () => (seed = (seed * 1103515245 + 12345) % 2 ** 31) / 2 ** 31
    for (let round = 0; round < 300; round++) {
      const size = 1 + Math.floor(random() * 24)
      // Newest first: a revision's parents come later in the list, or lie outside it.
      const nodes: Node[] = []
      for (let i = 0; i < size; i++) {
        const parents: number[] = []
        const count = random() < 0.15 ? 2 : random() < 0.9 ? 1 : 0
        for (let p = 0; p < count && i < size - 1; p++) {
          const parent = i + 1 + Math.floor(random() * (size - i - 1))
          if (!parents.includes(parent)) parents.push(parent)
        }
        const edges: Node["edges"][number][] = parents.map((p) => ({ to: id(100 + p), parent: id(100 + p), indirect: false }))
        if (random() < 0.1) edges.push({ to: null, parent: "f".repeat(40), indirect: true })
        nodes.push({ ...node(100 + i, `k${i}`, []), edges, parents: edges.map((edge) => edge.parent) })
      }
      const wc = Math.floor(random() * size)
      nodes[wc] = { ...nodes[wc], wc: true }

      const out = order(nodes)
      expect(out).toHaveLength(nodes.length)
      expect(new Set(out.map((n) => n.id))).toEqual(new Set(nodes.map((n) => n.id)))
      const at = new Map(out.map((n, i) => [n.id, i]))
      for (const n of out)
        for (const edge of n.edges) if (edge.to !== null) expect(at.get(edge.to)!).toBeGreaterThan(at.get(n.id)!)
      // The first revision drawn is the working copy or one of the changes above it.
      const above = new Set<string>([nodes[wc].id])
      for (let grew = true; grew; ) {
        grew = false
        for (const n of nodes)
          if (!above.has(n.id) && n.edges.some((e) => e.to !== null && above.has(e.to))) {
            above.add(n.id)
            grew = true
          }
      }
      expect(above.has(out[0].id)).toBe(true)
    }
  })
})

describe("graph rows", () => {
  test("a divergent change's rows stay apart", () => {
    const a = node(2, "d", [1], { divergent: true })
    const b = node(3, "d", [1], { divergent: true })
    expect(rowKey(a)).not.toBe(rowKey(b))
    expect(rowKey(node(4, "e", []))).toBe(change("e"))
    const rows = graphRows(state([a, b, node(1, "o", [])]))
    expect(new Set(rows.map((r) => r.key)).size).toBe(3)
  })

  test("what the plan did to a change: made it, rewrote it, or moved it along", () => {
    const s = state(arms, {
      touched: [change("m")],
      baseline: { [change("m")]: id(7), [change("n")]: id(8), [change("o")]: id(1) },
    })
    expect(planStatus(s, arms[0])).toBe("edited")
    expect(planStatus(s, arms[1])).toBe("followed")
    expect(planStatus(s, arms[2])).toBeNull()
    expect(planStatus(s, arms[3])).toBe("new")
    expect(planStatus(state(arms), arms[0])).toBeNull()
  })

  test("ages read as a few characters", () => {
    const now = Date.parse("2026-11-24T12:00:00Z")
    expect(ago("2026-11-24T11:59:30Z", now)).toBe("now")
    expect(ago("2026-11-24T11:45:00Z", now)).toBe("15m")
    expect(ago("2026-11-24T09:00:00Z", now)).toBe("3h")
    expect(ago("2026-11-20T12:00:00Z", now)).toBe("4d")
    expect(ago("2026-07-24T12:00:00Z", now)).toBe("4mo")
    expect(ago("not a time", now)).toBe("")
  })
})
