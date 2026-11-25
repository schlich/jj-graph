import { describe, expect, test } from "bun:test"
import * as A from "./actions"
import type { Node } from "./model"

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
    files: 2,
    paths: ["a.rs", "b rs.txt"],
    bookmarks: [],
    remotes: [],
    tags: [],
    workspaces: [],
    edges: parents.map((p) => ({ to: id(p), parent: id(p), indirect: false })),
    parents: parents.map(id),
    ...extra,
  }
}

// @ (3) on a change (2) on immutable trunk (1, bookmarked main); 4 merges 2 and 5.
const trunk = node(1, "t", [], { immutable: true, bookmarks: [{ name: "main" }] })
const middle = node(2, "m", [1])
const wc = node(3, "w", [2], { wc: true })
const side = node(5, "s", [1])
const merge = node(4, "x", [2, 5])
const nodes = [wc, merge, middle, side, trunk]
const now = A.situation(nodes)
const then = A.situation(nodes, true)

describe("what applies to a change", () => {
  test("immutable history can be built on, copied, bookmarked and read, not rewritten", () => {
    expect(A.availableFor(trunk, now)).toEqual(["new", "insert-after", "merge", "duplicate", "bookmark", "bookmark-move", "diff", "evolog"])
  })

  test("the working copy cannot be edited into the working copy", () => {
    expect(A.available("edit", wc, now)).toBe(false)
    expect(A.available("edit", middle, now)).toBe(true)
  })

  test("a squash needs one parent that can take it", () => {
    expect(A.available("squash", wc, now)).toBe(true)
    // Its only parent is immutable.
    expect(A.available("squash", middle, now)).toBe(false)
    // Two parents: which one?
    expect(A.available("squash", merge, now)).toBe(false)
  })

  test("splitting needs two files, discarding needs one", () => {
    expect(A.available("split", wc, now)).toBe(true)
    expect(A.available("split", node(6, "o", [2], { paths: ["one"] }), now)).toBe(false)
    expect(A.available("restore", node(7, "e", [2], { empty: true, files: 0, paths: [] }), now)).toBe(false)
  })

  test("the past can only be read", () => {
    expect(A.availableFor(wc, then)).toEqual(["diff", "evolog"])
    expect(A.moveChoices(wc, trunk, then)).toEqual([])
  })
})

describe("the commands they run", () => {
  test("every change is named by its full change id, a divergent one by its commit", () => {
    expect(A.command("new", wc)).toEqual(["new", change("w")])
    expect(A.command("edit", node(8, "d", [2], { divergent: true }))).toEqual(["edit", id(8)])
    expect(A.command("insert-before", middle)).toEqual(["new", "-B", change("m")])
    expect(A.command("squash", wc)).toEqual(["squash", "-r", change("w")])
    expect(A.command("restore", wc)).toEqual(["restore", "--changes-in", change("w")])
    expect(A.command("describe", wc)).toBeUndefined()
  })

  test("a split names its files exactly, whatever their characters", () => {
    expect(A.split(wc, "first", ["b rs.txt"])).toEqual(["split", "-r", change("w"), "-m", "first", 'root-file:"b rs.txt"'])
  })

  test("a bookmark is set even when that moves it backwards", () => {
    expect(A.setBookmark("main", middle)).toEqual(["bookmark", "set", "main", "-r", change("m"), "--allow-backwards"])
  })

  test("a move onto a change offers what jj can do there, most common first", () => {
    const titles = A.moveChoices(wc, side, now).map((choice) => choice.args.slice(0, 2).join(" "))
    expect(titles).toEqual(["rebase -s", "rebase -r", "rebase -b", "rebase -r", "rebase -r", "squash --from", "rebase -s", "duplicate " + change("w")])
    // Onto immutable history: nothing that rewrites it.
    const onTrunk = A.moveChoices(wc, trunk, now).map((choice) => choice.args.join(" "))
    expect(onTrunk.some((args) => args.includes("-B") || args.startsWith("squash"))).toBe(false)
    // Already a parent: no second edge to it.
    expect(A.moveChoices(wc, middle, now).some((choice) => choice.title === "Add as an extra parent")).toBe(false)
    expect(A.moveChoices(wc, wc, now)).toEqual([])
  })

  test("an extra parent keeps the ones it had", () => {
    const extra = A.moveChoices(wc, side, now).find((choice) => choice.title === "Add as an extra parent")!
    expect(extra.args).toEqual(["rebase", "-s", change("w"), "-o", change("m"), "-o", change("s")])
  })

  test("the two-change operations", () => {
    expect(A.pickCommand("merge", wc, side)).toEqual(["new", change("w"), change("s")])
    expect(A.pickCommand("squash-into", wc, middle)).toEqual(["squash", "--from", change("w"), "--into", change("m")])
    expect(A.pickCommand("squash-into", wc, trunk)).toBeUndefined()
    expect(A.pickCommand("bookmark-move", trunk, wc, "main")).toEqual(A.setBookmark("main", wc))
    expect(A.pickCommand("merge", wc, wc)).toBeUndefined()
  })

  test("a merge can stop merging either parent", () => {
    expect(A.removeParent(merge, id(5), now)).toEqual(["rebase", "-s", change("x"), "-o", change("m")])
    expect(A.removeParent(wc, id(2), now)).toBeUndefined()
  })

  test("commands read as the plan lists them", () => {
    expect(A.display(["rebase", "-s", change("w"), "-o", id(1)])).toBe(`jj rebase -s ${"w".repeat(8)} -o ${"1".repeat(8)}`)
    expect(A.display(["describe", change("w"), "-m", "Fix it"])).toBe(`jj describe ${"w".repeat(8)} -m "Fix it"`)
  })
})

describe("the action menu", () => {
  test("lists what applies, with keys and commands, and the change's bookmarks and parents", () => {
    const entries = A.menu(merge, now)
    const titles = entries.map((entry) => entry.title)
    expect(titles).toContain("Abandon")
    expect(titles).toContain("Stop merging “rev 2”")
    expect(titles).toContain("Copy the change id")
    expect(entries.find((entry) => entry.title === "New change on top")?.detail).toBe(`n  ·  jj new ${"x".repeat(8)}`)
    expect(entries.find((entry) => entry.title === "Squash into…")?.detail).toBe("⇧S")

    const onTrunk = A.menu(trunk, now).map((entry) => entry.title)
    expect(onTrunk).toEqual(expect.arrayContaining(["Move bookmark main…", "Rename bookmark main…", "Delete bookmark main"]))
    expect(onTrunk).not.toContain("Abandon")
  })

  test("in the past it reads only", () => {
    const titles = A.menu(trunk, then).map((entry) => entry.title)
    expect(titles).toEqual(["Show the diff", "Show its evolution", "Copy the change id", "Copy the commit id"])
  })
})
