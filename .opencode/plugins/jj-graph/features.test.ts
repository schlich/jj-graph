import { describe, expect, test } from "bun:test"
import { ciView, featureRows, tally, type Feature } from "./features"
import type { Node, State } from "./model"

const id = (n: number) => String(n).padStart(2, "0").repeat(20)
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

function state(nodes: Node[], verification: Record<string, string> = {}, diagnostics: State["jjr"]["diagnostics"] = []): State {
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
      diagnostics,
      verification,
    },
    dry: { active: false, base: null, stale: null, steps: [], redo: [] },
  }
}

const trunk = node(90, "z", [], { immutable: true, bookmarks: [{ name: "main" }], remotes: ["main@origin"] })
const blank = (n: number, c: string, parents: number[], extra: Partial<Node> = {}) =>
  node(n, c, parents, { description: "", empty: true, files: 0, paths: [], ...extra })
const names = (features: readonly Feature[]) => features.map((feature) => feature.name)
const step = (feature: Feature, which: string) => feature.steps.find((candidate) => candidate.id === which)!
const changes = (feature: Feature) => feature.changes.map((entry) => entry.node.prefix)

describe("which changes make a feature", () => {
  test("a line of changes above immutable history is one feature, named by its tip", () => {
    const { features, idle } = ciView(state([node(2, "b", [1], { wc: true }), node(1, "a", [90]), trunk]))
    expect(names(features)).toEqual(["rev 2"])
    expect(changes(features[0])).toEqual(["b", "a"])
    expect(features[0].wc).toBe(true)
    expect(features[0].workspaces).toEqual(["@"])
    expect(features[0].revset).toBe(`${change("b").slice(0, 8)} | ${change("a").slice(0, 8)}`)
    expect(idle).toEqual([])
  })

  test("two heads on the trunk are two features, the working copy's first", () => {
    const { features } = ciView(state([node(1, "a", [90]), node(2, "b", [90], { wc: true }), trunk]))
    expect(names(features)).toEqual(["rev 2", "rev 1"])
  })

  test("a bookmark below a head is a layer of its own, and the head is stacked on it", () => {
    const { features } = ciView(
      state([node(3, "c", [2]), node(2, "b", [1], { bookmarks: [{ name: "parser" }] }), node(1, "a", [90]), trunk]),
    )
    expect(names(features)).toEqual(["rev 3", "parser"])
    expect(changes(features[0])).toEqual(["c"])
    expect(changes(features[1])).toEqual(["b", "a"])
    expect(features[0].bases.map((base) => base.feature)).toEqual([features[1].key])
    expect(features[1].bases.map((base) => base.refs)).toEqual([["main", "main@origin"]])
  })

  test("a change two heads share is a feature both are stacked on", () => {
    const { features } = ciView(state([node(3, "c", [1]), node(2, "b", [1]), node(1, "a", [90]), trunk]))
    expect(names(features)).toEqual(["rev 3", "rev 2", "rev 1"])
    expect(features[0].bases[0].feature).toBe(features[2].key)
    expect(features[1].bases[0].feature).toBe(features[2].key)
  })

  test("an empty working copy on a feature is part of it and does not count against it", () => {
    const { features } = ciView(state([blank(2, "b", [1], { wc: true }), node(1, "a", [90], { bookmarks: [{ name: "parser" }] }), trunk]))
    expect(names(features)).toEqual(["parser"])
    expect(features[0].changes.map((entry) => entry.scratch)).toEqual([true, false])
    expect(features[0].wc).toBe(true)
    expect(step(features[0], "described").state).toBe("done")
    expect(step(features[0], "bookmarked").state).toBe("done")
    expect(features[0].revset).toBe(change("a").slice(0, 8))
  })

  test("an empty working copy on immutable history is no feature yet", () => {
    const view = ciView(state([blank(1, "a", [90], { wc: true }), trunk]))
    expect(view.features).toEqual([])
    expect(view.idle.map((entry) => entry.prefix)).toEqual(["a"])
    expect(tally(view)).toBe("no features")
  })

  test("a merge takes both of its arms", () => {
    const { features } = ciView(state([node(3, "c", [1, 2]), node(1, "a", [90]), node(2, "b", [90]), trunk]))
    expect(names(features)).toEqual(["rev 3"])
    expect(changes(features[0]).sort()).toEqual(["a", "b", "c"])
    expect(features[0].bases).toHaveLength(1)
  })
})

describe("what a feature stands on", () => {
  test("it is behind when immutable history has moved past its base", () => {
    const old = node(80, "y", [], { immutable: true })
    const tip = { ...trunk, edges: [{ to: id(80), parent: id(89), indirect: true }], parents: [id(89)] }
    const { features } = ciView(state([node(1, "a", [80]), node(2, "b", [90]), tip, old]))
    expect(features.map((feature) => feature.bases[0].behind)).toEqual([true, false])
  })

  test("a base the revset does not draw is still named", () => {
    const { features } = ciView(state([node(1, "a", [90])]))
    expect(features[0].bases).toEqual([{ id: id(90), refs: [], behind: false }])
  })
})

describe("the pipeline", () => {
  test("described, then bookmarked, then pushed", () => {
    const draft = ciView(state([node(1, "a", [90], { description: "" }), trunk])).features[0]
    expect(draft.stage).toBe("draft")
    expect(step(draft, "described").detail).toBe("1 of 1 change has no description")

    const ready = ciView(state([node(1, "a", [90]), trunk])).features[0]
    expect(ready.stage).toBe("ready")
    expect(step(ready, "pushed").detail).toBe("nothing to push yet")

    const bookmarked = ciView(state([node(1, "a", [90], { bookmarks: [{ name: "parser" }] }), trunk])).features[0]
    expect(bookmarked.stage).toBe("bookmarked")
    expect(bookmarked.bookmarks[0].remotes).toEqual([])
    expect(step(bookmarked, "pushed").detail).toBe("not pushed, or moved since the last push")

    const pushed = ciView(
      state([node(1, "a", [90], { bookmarks: [{ name: "parser" }], remotes: ["parser@origin"] }), trunk]),
    ).features[0]
    expect(pushed.stage).toBe("pushed")
    expect(pushed.tone).toBe("ok")
    expect(pushed.bookmarks[0].remotes).toEqual([{ remote: "origin", ref: "parser@origin", synced: true }])
    expect(pushed.remotes).toEqual([])
  })

  test("a remote that has the bookmark on an earlier change is behind, not pushed", () => {
    const { features } = ciView(
      state([node(2, "b", [1], { bookmarks: [{ name: "parser" }] }), node(1, "a", [90], { remotes: ["parser@origin"] }), trunk]),
    )
    expect(features).toHaveLength(1)
    const remote = features[0].bookmarks[0].remotes[0]
    expect(remote.synced).toBe(false)
    expect(remote.at?.node.prefix).toBe("a")
    expect(step(features[0], "pushed")).toMatchObject({ state: "todo", detail: "origin has an earlier change" })
    expect(features[0].stage).toBe("bookmarked")
  })

  test("a remote bookmark with no local one is listed apart", () => {
    const { features } = ciView(state([node(1, "a", [90], { remotes: ["theirs@origin"] }), trunk]))
    expect(features[0].remotes).toEqual(["theirs@origin"])
    expect(features[0].bookmarks).toEqual([])
  })

  test("a conflict, a divergent change or a conflicted bookmark blocks it", () => {
    const { features } = ciView(
      state([
        node(3, "c", [2], { bookmarks: [{ name: "parser", conflict: true }] }),
        node(2, "b", [1], { divergent: true }),
        node(1, "a", [90], { conflict: true }),
        trunk,
      ]),
    )
    expect(features[0].stage).toBe("blocked")
    expect(features[0].tone).toBe("error")
    expect(step(features[0], "clean").detail).toBe("1 conflicted change, 1 divergent change, parser conflicted")
  })

  test("the verify command's verdicts: red blocks, all green passes, anything else is not known", () => {
    const nodes = [node(2, "b", [1]), node(1, "a", [90]), trunk]
    const verified = (verdicts: Record<string, string>) => step(ciView(state(nodes, verdicts)).features[0], "verified")
    expect(verified({})).toMatchObject({ state: "unknown", detail: "the verify command has not run on it" })
    expect(verified({ [change("a")]: "green" })).toMatchObject({ state: "unknown", detail: "1 of 2 changes green" })
    expect(verified({ [change("a")]: "green", [change("b")]: "green" })).toMatchObject({ state: "done" })
    expect(verified({ [change("a")]: "green", [change("b")]: "red" })).toMatchObject({ state: "failed", detail: "1 change red" })
    expect(ciView(state(nodes, { [change("b")]: "red" })).features[0].stage).toBe("blocked")
  })
})

describe("the rest of its objects", () => {
  test("workspaces, tags and jjr's diagnostics about its changes", () => {
    const diagnostics = [
      { code: "MINE", severity: "warning" as const, message: "about a", affectedChanges: [change("a").slice(0, 12)] },
      { code: "OTHER", severity: "info" as const, message: "about nothing", affectedChanges: [] },
    ]
    const { features } = ciView(
      state([node(2, "b", [1], { workspaces: ["agent"], tags: ["v1"] }), node(1, "a", [90], { wc: true, workspaces: ["default"] }), trunk], {}, diagnostics),
    )
    expect(features[0].workspaces).toEqual(["@", "agent", "default"])
    expect(features[0].tags).toEqual(["v1"])
    expect(features[0].diagnostics.map((d) => d.code)).toEqual(["MINE"])
  })

  test("the header counts features by stage", () => {
    const view = ciView(
      state([node(1, "a", [90], { bookmarks: [{ name: "x" }], remotes: ["x@origin"] }), node(2, "b", [90]), node(3, "c", [90]), trunk]),
    )
    expect(tally(view)).toBe("3 features · 2 ready · 1 pushed")
  })

  test("the section's rows: one per feature, keyed by its tip, copying its revset", () => {
    const view = ciView(state([node(2, "b", [1], { wc: true, bookmarks: [{ name: "parser" }] }), node(1, "a", [90]), trunk]))
    const [row] = featureRows(view)
    expect(row.key).toBe(view.features[0].key)
    expect(row.label).toBe("@ parser")
    expect(row.detail).toBe("bookmarked · 2 changes · ✓ described ✓ conflict-free – verified ✓ bookmarked ○ pushed")
    expect(row.copy).toBe(view.features[0].revset)
    expect(row.lines).toContain("○ pushed: not pushed, or moved since the last push")
    expect(row.lines).toContain("bookmark parser: on no remote")
    expect(row.lines.some((line) => line.startsWith("base ") && line.endsWith("[main, main@origin]"))).toBe(true)
  })
})
