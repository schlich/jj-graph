import { describe, expect, test } from "bun:test"
import { createActor, SimulatedClock } from "xstate"
import type { State } from "./model"
import { backoff, changed, connect, published, RETRIES, type SourceClient } from "./source.machine"
import { badge, bindings, hints, selectedKey, viewMachine, type PlanFacts, type Rows, type Surface } from "./view.machine"

// Settle the promise callbacks the read actor chains on a client's answer.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function graph(head: string): State {
  return {
    repo: "/r",
    revset: "all()",
    defaultRevset: "all()",
    head,
    viewing: null,
    truncated: false,
    nodes: [],
    ops: [],
    baseline: null,
    touched: [],
    rewound: false,
    jjr: {
      summary: { shape: "single", status: "clean", mutableCount: 0, conflictedCount: 0, divergentCount: 0 },
      diagnostics: [],
      verification: {},
    },
    dry: { active: false, base: null, stale: null, steps: [], redo: [] },
  }
}

/** A client whose reads are answered by the test, in any order. */
function controlledClient() {
  const reads: { signal: AbortSignal; answer(state: State): void; fail(error: unknown): void }[] = []
  let inFlight = 0
  let mostInFlight = 0
  let refreshes = 0
  const client: SourceClient = {
    state: (signal) =>
      new Promise<State>((resolve, reject) => {
        inFlight++
        mostInFlight = Math.max(mostInFlight, inFlight)
        const done = () => inFlight--
        signal.addEventListener("abort", done, { once: true })
        reads.push({
          signal,
          answer: (state) => {
            if (!signal.aborted) done()
            resolve(state)
          },
          fail: (error) => {
            if (!signal.aborted) done()
            reject(error)
          },
        })
      }),
    refresh: async () => {
      refreshes++
    },
  }
  return { client, reads, mostInFlight: () => mostInFlight, refreshes: () => refreshes }
}

const booting = { type: "rpc.unavailable" }

describe("graph source", () => {
  test("reads on start and shows what it read", async () => {
    const { client, reads } = controlledClient()
    const source = createActor(connect(client)).start()
    expect(source.getSnapshot().matches("loading")).toBe(true)
    reads[0].answer(graph("a"))
    await settle()
    expect(source.getSnapshot().matches("ready")).toBe(true)
    expect(source.getSnapshot().context.state?.head).toBe("a")
    expect(source.getSnapshot().context.summary?.head).toBe("a")
  })

  test("asks a starting location again with a growing backoff, then decides jj-graph is absent", async () => {
    const clock = new SimulatedClock()
    const { client, reads } = controlledClient()
    const source = createActor(connect(client), { clock }).start()
    for (let attempt = 1; attempt <= RETRIES; attempt++) {
      reads[attempt - 1].fail(booting)
      await settle()
      expect(source.getSnapshot().matches("waiting")).toBe(true)
      clock.increment(backoff(attempt) - 1)
      expect(reads).toHaveLength(attempt)
      clock.increment(1)
      expect(reads).toHaveLength(attempt + 1)
    }
    reads[RETRIES].fail(booting)
    await settle()
    expect(source.getSnapshot().matches("absent")).toBe(true)
    // A change proves jj-graph runs after all.
    source.send(changed({ ...summaryOf("b") }))
    expect(source.getSnapshot().matches("loading")).toBe(true)
  })

  // Regression: the desktop loader started a read for every change, so two
  // reads could overlap and the older answer could land last.
  test("a change during a read waits for it and reads once more, one read at a time", async () => {
    const tracked = controlledClient()
    const source = createActor(connect(tracked.client)).start()
    source.send(changed(summaryOf("b")))
    source.send(changed(summaryOf("c")))
    expect(tracked.reads).toHaveLength(1)
    expect(source.getSnapshot().matches({ loading: "stale" })).toBe(true)
    tracked.reads[0].answer(graph("a"))
    await settle()
    // The stale answer is shown while the next read runs.
    expect(source.getSnapshot().context.state?.head).toBe("a")
    expect(source.getSnapshot().matches({ loading: "current" })).toBe(true)
    expect(tracked.reads).toHaveLength(2)
    tracked.reads[1].answer(graph("c"))
    await settle()
    expect(source.getSnapshot().matches("ready")).toBe(true)
    expect(source.getSnapshot().context.state?.head).toBe("c")
    expect(tracked.mostInFlight()).toBe(1)
  })

  // Regression: the TUI applied a read that was in flight when jj-graph said
  // it could no longer read the repository, putting a graph back on screen.
  test("jj-graph going away drops the read in flight", async () => {
    const { client, reads } = controlledClient()
    const source = createActor(connect(client)).start()
    source.send(changed({ unavailable: "jj-graph exited (code 1)" }))
    expect(reads[0].signal.aborted).toBe(true)
    reads[0].answer(graph("late"))
    await settle()
    const snapshot = source.getSnapshot()
    expect(snapshot.matches("unavailable")).toBe(true)
    expect(snapshot.context.state).toBeNull()
    expect(published(snapshot)).toEqual({ unavailable: "jj-graph exited (code 1)" })
  })

  test("a read that jj-graph cannot answer, and an unexpected failure that keeps the last graph", async () => {
    const { client, reads } = controlledClient()
    const source = createActor(connect(client)).start()
    reads[0].fail({ type: "unavailable", message: "x", data: { reason: "not a jj repository" } })
    await settle()
    expect(source.getSnapshot().matches("unavailable")).toBe(true)
    expect(source.getSnapshot().context.reason).toBe("not a jj repository")

    source.send(changed(summaryOf("a")))
    reads[1].answer(graph("a"))
    await settle()
    source.send(changed(summaryOf("b")))
    reads[2].fail(new Error("socket closed"))
    await settle()
    expect(source.getSnapshot().matches("failed")).toBe(true)
    expect(source.getSnapshot().context.error).toBe("socket closed")
    expect(source.getSnapshot().context.state?.head).toBe("a")
  })

  test("refresh asks the server plugin to re-read, then reads", async () => {
    const tracked = controlledClient()
    const source = createActor(connect(tracked.client)).start()
    tracked.reads[0].answer(graph("a"))
    await settle()
    source.send({ type: "REFRESH" })
    expect(source.getSnapshot().matches("refreshing")).toBe(true)
    expect(source.getSnapshot().can({ type: "REFRESH" })).toBe(false)
    await settle()
    expect(tracked.refreshes()).toBe(1)
    expect(source.getSnapshot().matches("loading")).toBe(true)
    expect(tracked.reads).toHaveLength(2)
  })
})

function summaryOf(head: string) {
  return {
    repo: "/r",
    head,
    mutable: 0,
    conflicted: 0,
    divergent: 0,
    shape: "single",
    status: "clean",
    diagnostics: { errors: 0, warnings: 0, info: 0 },
    plan: { active: false, steps: [], redo: 0, stale: null },
    tone: "ok" as const,
  }
}

const rows = (graphKeys: string[], plan: string[] = []): Rows => ({ graph: graphKeys, plan, jjr: [], ops: [], ci: [] })

function view(surface: Surface = "gui") {
  const actor = createActor(viewMachine, { input: { surface } }).start()
  const emitted: { type: string }[] = []
  for (const type of ["copy", "scroll", "refresh", "fullscreen", "close", "act", "palette", "plan", "prompt", "restore"] as const)
    actor.on(type, (event) => emitted.push(event))
  return { actor, emitted }
}

/**
 * A desktop panel on a small graph: the working copy on two changes that can
 * still be rewritten, over an immutable trunk bookmarked main, and three
 * operations, newest first.
 */
function graphView(plan: PlanFacts = { steps: 0, redo: 0, stale: false }) {
  const panel = view("gui")
  panel.actor.send({ type: "FOCUS" })
  panel.actor.send({
    type: "ROWS",
    rows: { graph: ["wc", "top", "mid", "trunk"], plan: [], jjr: [], ops: ["op3", "op2", "op1"], ci: [] },
    wc: "wc",
    allowed: {
      wc: ["new", "describe", "squash", "squash-into", "abandon", "move", "diff"],
      top: ["new", "edit", "describe", "squash-into", "abandon", "move", "diff"],
      mid: ["new", "edit", "describe", "abandon", "move", "diff"],
      trunk: ["new", "bookmark-move", "diff"],
    },
    mutable: ["wc", "top", "mid"],
    plan,
  })
  return panel
}

describe("graph view", () => {
  test("the mode line reads PROMPT until the panel has the keyboard, then NORMAL and DETAIL", () => {
    const { actor } = view()
    expect(badge(actor.getSnapshot())).toBe("PROMPT")
    actor.send({ type: "FOCUS" })
    expect(badge(actor.getSnapshot())).toBe("NORMAL")
    actor.send({ type: "ROWS", rows: rows(["a"]), wc: null })
    actor.send({ type: "OPEN" })
    expect(badge(actor.getSnapshot())).toBe("DETAIL")
    actor.send({ type: "BLUR" })
    expect(badge(actor.getSnapshot())).toBe("PROMPT")
    actor.send({ type: "FOCUS" })
    actor.send({ type: "BACK" })
    expect(badge(actor.getSnapshot())).toBe("NORMAL")
  })

  test("the hint line lists each surface's keys and dims what the machine would refuse", () => {
    const labels = (surface: Surface) => hints(view(surface).actor.getSnapshot()).map((h) => h.hint)
    // The desktop app adds dry-running a typed command and drawing another revset.
    expect(labels("gui")).toEqual(["j/k", "h/l", "⏎", "y", "r", ":", "/"])
    expect(labels("panel")).toEqual(["j/k", "h/l", "⏎", "y", "r", "f", "esc"])
    expect(labels("screen")).toEqual(["j/k", "h/l", "⏎", "y", "r", "esc"])

    const { actor } = view()
    const enabled = () => Object.fromEntries(hints(actor.getSnapshot()).map((h) => [h.hint, h.enabled]))
    expect(enabled()["⏎"]).toBe(false)
    expect(enabled()["y"]).toBe(false)
    actor.send({ type: "ROWS", rows: rows(["a"]), wc: null })
    expect(enabled()["⏎"]).toBe(true)
    actor.send({ type: "OPEN" })
    expect(hints(actor.getSnapshot()).map((h) => h.hint)).toEqual(["j/k", "y", "esc"])
  })

  test("no key does two things in one mode", () => {
    const unique = (actor: ReturnType<typeof view>["actor"]) => {
      const keys = bindings(actor.getSnapshot()).flatMap((b) => [...b.gui, ...b.tui.split(",")]).filter(Boolean)
      const gui = bindings(actor.getSnapshot()).flatMap((b) => b.gui)
      const tui = bindings(actor.getSnapshot()).flatMap((b) => b.tui.split(",")).filter(Boolean)
      expect(new Set(gui).size).toBe(gui.length)
      expect(new Set(tui).size).toBe(tui.length)
      expect(keys.length).toBeGreaterThan(0)
    }
    for (const surface of ["gui", "panel", "screen"] as const) {
      const { actor } = view(surface)
      actor.send({ type: "ROWS", rows: rows(["a"]), wc: null })
      for (const open of [false, true]) {
        if (open) actor.send({ type: "OPEN" })
        unique(actor)
      }
    }
    // The desktop app's own modes: choosing a destination, and looking back.
    const gui = graphView()
    gui.actor.send({ type: "ACT", action: "move" })
    expect(gui.actor.getSnapshot().matches({ mode: "pick" })).toBe(true)
    unique(gui.actor)
    gui.actor.send({ type: "BACK" })
    gui.actor.send({ type: "TRAVEL", by: -1 })
    expect(gui.actor.getSnapshot().matches({ mode: "past" })).toBe(true)
    unique(gui.actor)
  })

  test("the TUI declares none of the desktop app's graph keys", () => {
    for (const surface of ["panel", "screen"] as const) {
      const { actor, emitted } = view(surface)
      actor.send({ type: "ROWS", rows: rows(["a", "b"]), wc: "a", allowed: { a: ["new", "move"], b: ["new"] } })
      expect(bindings(actor.getSnapshot()).some((b) => b.event.type === "ACT" || b.event.type === "PLAN")).toBe(false)
      // Nor does the machine act for it, should the event arrive anyway.
      actor.send({ type: "PROMPT", kind: "command" })
      actor.send({ type: "TRAVEL", by: -1 })
      expect(emitted.filter((event) => event.type === "prompt")).toEqual([])
      expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
    }
  })

  test("the graph starts on the working copy", () => {
    const { actor } = view()
    actor.send({ type: "ROWS", rows: rows(["a", "b", "c"]), wc: "b" })
    expect(selectedKey(actor.getSnapshot().context)).toBe("b")
  })

  // Regression: the cursor was a position, so a change added above the
  // selection moved it to another change, and an open detail switched rows.
  test("the selection and an open detail stay on their change when rows move", () => {
    const { actor } = view()
    actor.send({ type: "ROWS", rows: rows(["a", "b", "c"]), wc: null })
    actor.send({ type: "MOVE", by: 2 })
    expect(selectedKey(actor.getSnapshot().context)).toBe("c")
    actor.send({ type: "ROWS", rows: rows(["new", "a", "b", "c"]), wc: null })
    expect(selectedKey(actor.getSnapshot().context)).toBe("c")
    actor.send({ type: "OPEN" })
    actor.send({ type: "ROWS", rows: rows(["newer", "new", "a", "b", "c"]), wc: null })
    expect(actor.getSnapshot().matches({ mode: "detail" })).toBe(true)
    expect(selectedKey(actor.getSnapshot().context)).toBe("c")
    // The row it was opened on goes away: back to the list, on what took its place.
    actor.send({ type: "ROWS", rows: rows(["newer", "new", "a", "b"]), wc: null })
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
    expect(selectedKey(actor.getSnapshot().context)).toBe("b")
  })

  test("sections cycle, keep their own selection, and always open on the list", () => {
    const { actor } = view()
    actor.send({ type: "ROWS", rows: rows(["a", "b"], ["s1", "s2"]), wc: null })
    actor.send({ type: "MOVE", by: 1 })
    actor.send({ type: "NEXT_SECTION" })
    expect(actor.getSnapshot().context.section).toBe("plan")
    expect(selectedKey(actor.getSnapshot().context)).toBe("s1")
    actor.send({ type: "OPEN" })
    actor.send({ type: "SHOW", section: "graph" })
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
    expect(selectedKey(actor.getSnapshot().context)).toBe("b")
    actor.send({ type: "PREV_SECTION" })
    expect(actor.getSnapshot().context.section).toBe("ci")
    actor.send({ type: "NEXT_SECTION" })
    expect(actor.getSnapshot().context.section).toBe("graph")
  })

  test("a click selects a row, and a second click opens it", () => {
    const { actor } = view()
    actor.send({ type: "ROWS", rows: rows(["a", "b"]), wc: null })
    actor.send({ type: "PICK", key: "b" })
    expect(selectedKey(actor.getSnapshot().context)).toBe("b")
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
    actor.send({ type: "PICK", key: "b" })
    expect(actor.getSnapshot().matches({ mode: "detail" })).toBe(true)
  })

  test("copy, refresh, scroll, full screen and close are emitted, each only where it applies", () => {
    const gui = view("gui")
    gui.actor.send({ type: "COPY" })
    expect(gui.emitted).toEqual([])
    gui.actor.send({ type: "ROWS", rows: rows(["a"]), wc: null })
    gui.actor.send({ type: "COPY" })
    gui.actor.send({ type: "REFRESH" })
    gui.actor.send({ type: "FULLSCREEN" })
    gui.actor.send({ type: "CLOSE" })
    gui.actor.send({ type: "OPEN" })
    gui.actor.send({ type: "SCROLL", by: 1 })
    expect(gui.emitted).toEqual([
      { type: "copy", section: "graph", key: "a" },
      { type: "refresh" },
      { type: "scroll", by: 1 },
    ])

    const panel = view("panel")
    panel.actor.send({ type: "FULLSCREEN" })
    panel.actor.send({ type: "CLOSE" })
    expect(panel.emitted).toEqual([{ type: "fullscreen" }, { type: "close" }])
    const screen = view("screen")
    screen.actor.send({ type: "FULLSCREEN" })
    screen.actor.send({ type: "CLOSE" })
    expect(screen.emitted).toEqual([{ type: "close" }])
  })
})

describe("graph operations (desktop app)", () => {
  test("a key acts on the selected change, only where the change allows it", () => {
    const { actor, emitted } = graphView()
    // The graph starts on the working copy, which cannot be edited: it already is the working copy.
    actor.send({ type: "ACT", action: "edit" })
    expect(emitted).toEqual([])
    actor.send({ type: "ACT", action: "describe" })
    expect(emitted).toEqual([{ type: "act", action: "describe", key: "wc", at: null }])
    // Immutable history takes a child, and nothing that rewrites it.
    actor.send({ type: "LAST" })
    actor.send({ type: "ACT", action: "abandon" })
    actor.send({ type: "ACT", action: "new" })
    expect(emitted).toEqual([
      { type: "act", action: "describe", key: "wc", at: null },
      { type: "act", action: "new", key: "trunk", at: null },
    ])
    // Outside the graph a change's keys do nothing.
    actor.send({ type: "SHOW", section: "ops" })
    expect(actor.getSnapshot().can({ type: "ACT", action: "new" })).toBe(false)
  })

  test("the hint line names what the selected change allows", () => {
    const { actor } = graphView()
    const shown = () => hints(actor.getSnapshot()).map((hint) => hint.label)
    expect(shown()).toContain("describe")
    expect(shown()).not.toContain("edit")
    actor.send({ type: "SELECT", key: "top" })
    expect(shown()).toContain("edit")
    actor.send({ type: "LAST" })
    expect(shown()).not.toContain("describe")
    expect(shown()).toContain("new")
  })

  test("a move asks for its destination, skipping the change itself, and emits both", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "SELECT", key: "top" })
    actor.send({ type: "ACT", action: "move" })
    expect(badge(actor.getSnapshot())).toBe("PICK")
    expect(actor.getSnapshot().context.pick).toEqual({ action: "move", source: "top", target: null })
    // Nothing to choose until a destination is.
    expect(actor.getSnapshot().can({ type: "CHOOSE" })).toBe(false)
    actor.send({ type: "MOVE", by: -1 })
    expect(actor.getSnapshot().context.pick?.target).toBe("wc")
    actor.send({ type: "MOVE", by: 1 })
    expect(actor.getSnapshot().context.pick?.target).toBe("mid")
    actor.send({ type: "CHOOSE" })
    expect(emitted).toEqual([{ type: "act", action: "move", key: "top", target: "mid", at: null }])
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
    // The change that moved stays selected.
    expect(selectedKey(actor.getSnapshot().context)).toBe("top")
  })

  test("a squash lands only on a change that can still be rewritten", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "ACT", action: "squash-into" })
    actor.send({ type: "LAST" })
    expect(actor.getSnapshot().context.pick?.target).toBe("mid")
    // Immutable history is not a destination, by click or by pointer.
    actor.send({ type: "PICK", key: "trunk" })
    actor.send({ type: "HOVER", key: "trunk" })
    expect(actor.getSnapshot().context.pick?.target).toBe("mid")
    expect(emitted).toEqual([])
    actor.send({ type: "PICK", key: "top" })
    expect(emitted).toEqual([{ type: "act", action: "squash-into", key: "wc", target: "top", at: null }])
  })

  test("cancelling a pick moves nothing, and neither does the change going away", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "ACT", action: "move" })
    actor.send({ type: "MOVE", by: 1 })
    actor.send({ type: "BACK" })
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
    actor.send({ type: "ACT", action: "move" })
    actor.send({ type: "ROWS", rows: { graph: ["top", "mid", "trunk"], plan: [], jjr: [], ops: [], ci: [] }, wc: null })
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
    expect(emitted).toEqual([])
  })

  test("a bookmark move carries its bookmark to the destination", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "LAST" })
    actor.send({ type: "ACT", action: "bookmark-move", name: "main" })
    actor.send({ type: "FIRST" })
    actor.send({ type: "CHOOSE" })
    expect(emitted).toEqual([{ type: "act", action: "bookmark-move", key: "trunk", target: "wc", name: "main", at: null }])
  })

  test("the plan's keys work while they apply, and the hint line shows them only then", () => {
    const empty = graphView()
    for (const action of ["undo", "redo", "apply", "discard"] as const)
      expect(empty.actor.getSnapshot().can({ type: "PLAN", action })).toBe(false)
    expect(hints(empty.actor.getSnapshot()).map((h) => h.label)).not.toContain("apply")

    const open = graphView({ steps: 2, redo: 0, stale: false })
    expect(hints(open.actor.getSnapshot()).map((h) => h.label)).toEqual(expect.arrayContaining(["undo", "apply", "discard"]))
    open.actor.send({ type: "PLAN", action: "redo" })
    open.actor.send({ type: "PLAN", action: "apply" })
    expect(open.emitted).toEqual([{ type: "plan", action: "apply" }])

    // A stale plan cannot be applied until it is undone far enough.
    const stale = graphView({ steps: 1, redo: 1, stale: true })
    expect(stale.actor.getSnapshot().can({ type: "PLAN", action: "apply" })).toBe(false)
    expect(stale.actor.getSnapshot().can({ type: "PLAN", action: "undo" })).toBe(true)
    expect(stale.actor.getSnapshot().can({ type: "PLAN", action: "redo" })).toBe(true)
    expect(stale.actor.getSnapshot().can({ type: "PLAN", action: "discard" })).toBe(true)
  })

  test("looking back steps through the operations; the newest is now unless a plan is open", () => {
    const { actor } = graphView()
    actor.send({ type: "TRAVEL", by: -1 })
    expect(badge(actor.getSnapshot())).toBe("HISTORY")
    expect(actor.getSnapshot().context.viewing).toBe("op2")
    actor.send({ type: "TRAVEL", by: -1 })
    expect(actor.getSnapshot().context.viewing).toBe("op1")
    // The oldest operation is as far back as it goes.
    actor.send({ type: "TRAVEL", by: -1 })
    expect(actor.getSnapshot().context.viewing).toBe("op1")
    actor.send({ type: "TRAVEL", by: 1 })
    actor.send({ type: "TRAVEL", by: 1 })
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)

    // With a dry run open, the newest operation is the repository without the plan.
    const dry = graphView({ steps: 1, redo: 0, stale: false })
    dry.actor.send({ type: "TRAVEL", by: -1 })
    expect(dry.actor.getSnapshot().context.viewing).toBe("op3")
  })

  test("the past can be read and restored to, not changed", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "TRAVEL", by: -1 })
    // The panel sends the past's rows, which allow only reading.
    const read = ["diff", "evolog"] as const
    actor.send({
      type: "ROWS",
      rows: { graph: ["wc", "top", "mid", "trunk"], plan: [], jjr: [], ops: ["op3", "op2", "op1"], ci: [] },
      wc: "wc",
      allowed: { wc: [...read], top: [...read], mid: [...read], trunk: [...read] },
    })
    actor.send({ type: "ACT", action: "describe" })
    actor.send({ type: "ACT", action: "diff" })
    expect(emitted).toEqual([{ type: "act", action: "diff", key: "wc", at: "op2" }])
    actor.send({ type: "RESTORE" })
    expect(emitted.at(-1)).toEqual({ type: "restore", op: "op2" })
    expect(actor.getSnapshot().matches({ mode: "normal" })).toBe(true)
  })

  test("from the operation log: restore to one, or look at the graph it left", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "SHOW", section: "ops" })
    // The newest operation is now: nothing to look back at or restore to.
    expect(actor.getSnapshot().can({ type: "LOOK" })).toBe(false)
    expect(actor.getSnapshot().can({ type: "RESTORE" })).toBe(false)
    actor.send({ type: "MOVE", by: 2 })
    actor.send({ type: "RESTORE" })
    expect(emitted).toEqual([{ type: "restore", op: "op1" }])
    actor.send({ type: "LOOK" })
    expect(actor.getSnapshot().context.section).toBe("graph")
    expect(actor.getSnapshot().context.viewing).toBe("op1")
    actor.send({ type: "NOW" })
    expect(badge(actor.getSnapshot())).toBe("NORMAL")
  })

  test("space offers every operation on the change, and @ goes back to the working copy", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "LAST" })
    actor.send({ type: "PALETTE" })
    expect(emitted).toEqual([{ type: "palette", key: "trunk", at: null }])
    actor.send({ type: "WC" })
    expect(selectedKey(actor.getSnapshot().context)).toBe("wc")
  })

  test("prompts are the desktop app's, and only from the list", () => {
    const { actor, emitted } = graphView()
    actor.send({ type: "PROMPT", kind: "command" })
    actor.send({ type: "OPEN" })
    actor.send({ type: "PROMPT", kind: "revset" })
    expect(emitted).toEqual([{ type: "prompt", kind: "command" }])
  })
})
