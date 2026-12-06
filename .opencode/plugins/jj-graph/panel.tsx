// The desktop app's jj graph panel (gui.tsx adds it to the session's side
// region): the graph, the dry-run plan, jjr's diagnostics, the operation log
// and the CI view of each feature (ci.tsx), fed by the jj-graph RPC (rpc.ts) that the server part (index.ts)
// publishes.
//
// The graph is drawn, not typed: graph.tsx draws each revision's node and
// edges as jj's own log lays them out (dag.ts), in the app's colours. And it
// acts: every basic jj operation on a change (new, edit, describe, squash,
// split, move, duplicate, abandon, bookmarks, diff, evolution) is a key, an
// entry in the change's menu, or a drag onto another change, and each one is
// one more step of the dry-run plan the agent's jj-graph tools share. Nothing
// reaches the repository until Apply, and Apply can be undone.
//
// Two XState machines run the tab: source.machine.ts reads the session's
// directory, and view.machine.ts holds the panel's focus, mode, section and
// selection and decides which operation may run on which change. The panel's
// bottom line always names the mode (NORMAL, DETAIL, PICK, HISTORY, or PROMPT
// while it does not have keyboard focus) and lists the keys that work in it,
// both read from the view machine's current state.
// Only types from the plugin SDK: the host hands the panel everything it uses
// through `ctx` and the session.
import type { MountedSession, Plugin, UiMenuEntry, UiMenuItem } from "@opencode/plugin/gui"
import { createEffect, createMemo, createResource, createSignal, For, on, onCleanup, Show } from "solid-js"
import { createActor } from "xstate"
import * as A from "./actions"
import { useSnapshot } from "./actor"
import * as D from "./dag"
import { Features } from "./ci"
import { DiffDialog, EvologDialog, failure, RevsetDialog, SplitDialog, TextDialog } from "./dialogs"
import * as F from "./features"
import { Graph, type GraphItem } from "./graph"
import * as M from "./model"
import { JjGraph } from "./rpc"
import { changed, connect } from "./source.machine"
import type { ApplyUndo, PlanResult, StepResult, Version } from "./tools"
import * as V from "./view.machine"

export type Ctx = Parameters<Plugin.Setup>[0]

const EMPTY: Readonly<Record<V.SectionID, string>> = {
  graph: "No revisions in the revset.",
  plan: "No dry run is open. Every operation on the graph starts one.",
  jjr: "No diagnostics.",
  ops: "No operations.",
  ci: "No features: nothing above immutable history. One shows here once it has a change.",
}

/** One source actor for the session's directory on its server, replaced when either changes. */
function useSource(session: () => MountedSession, revset: () => string) {
  const source = createMemo(() => {
    const directory = session().directory
    const rpc = session().server.client.rpc(JjGraph)
    const actor = createActor(
      connect({
        // The revset is read on every read, so changing it needs only a refresh.
        state: async (signal) =>
          (await rpc.state(revset() ? { revset: revset() } : {}, { location: { directory }, signal })) as M.State,
        refresh: () => rpc.refresh({}, { location: { directory } }),
      }),
    ).start()
    const controller = new AbortController()
    rpc.events.on(
      "changed",
      (event) => {
        if (event.location.directory === directory) actor.send(changed(event.data.summary as M.Published))
      },
      { signal: controller.signal },
    )
    onCleanup(() => {
      controller.abort()
      actor.stop()
    })
    return actor
  })
  const snapshot = createMemo(() => useSnapshot(source()))
  return { source, snapshot: () => snapshot()() }
}

const keysOf = (rows: Record<V.SectionID, M.Row[]>): V.Rows => ({
  graph: rows.graph.map((row) => row.key),
  plan: rows.plan.map((row) => row.key),
  jjr: rows.jjr.map((row) => row.key),
  ops: rows.ops.map((row) => row.key),
  ci: rows.ci.map((row) => row.key),
})

/** Operations that make a change; the graph selects it once it shows. */
const CREATES: ReadonlySet<A.ActionID> = new Set(["new", "insert-after", "insert-before", "duplicate", "merge", "split"])

/** What a section tab's dot says. */
const TONES: Readonly<Record<M.Tone, string>> = {
  error: "needs attention",
  warn: "has warnings",
  busy: "a dry run is open",
  ok: "fine",
  idle: "",
}

const VERBS: Partial<Record<A.ActionID, string>> = {
  move: "Move",
  merge: "Merge",
  "squash-into": "Squash",
  "bookmark-move": "Move bookmark",
}

export function GraphPanel(props: { ctx: Ctx; session: MountedSession }) {
  const ctx = props.ctx
  const [revset, setRevset] = createSignal("")
  const graph = useSource(() => props.session, revset)
  const live = () => graph.snapshot().context.state ?? undefined
  // The CI section reads its own revset, all of the work in progress, whatever the graph draws.
  const ciSource = useSource(
    () => props.session,
    () => F.REVSET,
  )
  const ci = createMemo(() => {
    const value = ciSource.snapshot().context.state
    return value ? F.ciView(value) : undefined
  })
  const refresh = () => {
    graph.source().send({ type: "REFRESH" })
    ciSource.source().send({ type: "REFRESH" })
  }
  const rpc = () => props.session.server.client.rpc(JjGraph)
  const where = () => ({ location: { directory: props.session.directory } })

  const view = createActor(V.viewMachine, { input: { surface: "gui" } }).start()
  onCleanup(() => view.stop())
  const snapshot = useSnapshot(view)

  // The clock the rows' ages read; a minute is fine enough.
  const [now, setNow] = createSignal(Date.now())
  const clock = setInterval(() => setNow(Date.now()), 30_000)
  onCleanup(() => clearInterval(clock))

  // HISTORY: the graph as an earlier operation left it. The past does not change, so one read each.
  const viewing = createMemo(() => (snapshot().matches({ mode: "past" }) ? snapshot().context.viewing : null))
  const [past] = createResource(
    () => (viewing() ? { at: viewing()!, ...(revset() ? { revset: revset() } : {}) } : false),
    async (input) => (await rpc().state(input, where())) as M.State,
  )
  createEffect(
    on(
      () => past.error,
      (error) => {
        if (!error) return
        ctx.toast.show({ title: "Cannot look back there", description: failure(error), variant: "error" })
        view.send({ type: "NOW" })
      },
    ),
  )
  const state = createMemo<M.State | undefined>(() => (viewing() ? (past.latest ?? live()) : live()))

  const nodes = createMemo(() => M.order(state()?.nodes ?? []))
  const placement = createMemo(() => D.place(nodes()))
  const situation = createMemo(() => A.situation(state()?.nodes ?? [], viewing() !== null))
  const items = createMemo<GraphItem[]>(() => {
    const value = state()
    if (!value) return []
    const touched = new Set(value.touched)
    return nodes().map((node) => {
      const status = M.planStatus(value, node, touched)
      const was = value.baseline?.[node.change]
      const verified = value.jjr.verification[node.change]
      return {
        key: M.rowKey(node),
        node,
        status,
        ...(status !== null && was !== undefined && was !== node.id ? { was } : {}),
        ...(verified && verified !== "unknown" ? { verified } : {}),
      }
    })
  })
  const byKey = createMemo(() => new Map(items().map((item) => [item.key, item.node])))
  const rows = createMemo<Record<V.SectionID, M.Row[]>>(() => {
    const value = state()
    const features = F.featureRows(ci() ?? { features: [], idle: [] })
    if (!value) return { graph: [], plan: [], jjr: [], ops: [], ci: features }
    return { graph: M.graphRows(value), plan: M.planRows(value), jjr: M.diagnosticRows(value), ops: M.opRows(value), ci: features }
  })
  const summary = createMemo(() => {
    const value = live()
    return value ? M.summarize(value) : undefined
  })

  // The machine learns the rows, and what the graph allows on each change.
  createEffect(() => {
    const value = state()
    const at = situation()
    view.send({
      type: "ROWS",
      rows: keysOf(rows()),
      wc: items().find((item) => item.node.wc)?.key ?? null,
      allowed: Object.fromEntries(items().map((item) => [item.key, A.availableFor(item.node, at)])),
      mutable: items().flatMap((item) => (item.node.immutable ? [] : [item.key])),
      ...(value ? { plan: { steps: value.dry.steps.length, redo: value.dry.redo.length, stale: value.dry.stale !== null } } : {}),
    })
  })

  // After an operation that makes a change, select the change once it shows.
  let expecting: ReadonlySet<string> | null = null
  createEffect(
    on(items, (list) => {
      const before = expecting
      if (!before) return
      const fresh = list.find((item) => !before.has(item.key))
      if (!fresh) return
      expecting = null
      view.send({ type: "SELECT", key: fresh.key })
    }),
  )

  const section = () => snapshot().context.section
  const list = createMemo(() => rows()[section()])
  const index = createMemo(() => V.cursorIndex(snapshot().context))
  const selected = createMemo<M.Row | undefined>(() => list()[index()])
  const selectedKey = createMemo(() => V.selectedKey(snapshot().context))
  const pick = createMemo(() => (snapshot().matches({ mode: "pick" }) ? snapshot().context.pick : null))
  let root: HTMLDivElement | undefined
  let scroller: HTMLDivElement | undefined
  let detail: HTMLDivElement | undefined
  const refocus = () => root?.focus({ preventScroll: true })
  // Keep the selection, or in PICK the destination, in view.
  createEffect(
    on([index, () => pick()?.target], ([row, target]) => {
      const selector = target ? `[data-key="${CSS.escape(target)}"]` : `[data-row="${row}"]`
      scroller?.querySelector(selector)?.scrollIntoView({ block: "nearest" })
    }),
  )

  // ---------------------------------------------------------------- running operations

  const [busy, setBusy] = createSignal(false)

  async function run(input: { args?: readonly string[]; command?: string }, options: { creates?: boolean } = {}) {
    if (busy()) return
    setBusy(true)
    const before = options.creates ? new Set(items().map((item) => item.key)) : null
    if (before) expecting = before
    try {
      const result = (await rpc().run(input.args ? { args: [...input.args] } : { command: input.command ?? "" }, where())) as StepResult
      if (!result.step) {
        if (expecting === before) expecting = null
        ctx.toast.show({ title: "Nothing to preview", description: result.message })
      } else if (result.warnings.length > 0) {
        ctx.toast.show({ title: `Previewed: ${result.step}`, description: result.warnings.join("\n"), duration: 9000 })
      }
      // Not every command makes a change; stop waiting for one after a while.
      if (before)
        setTimeout(() => {
          if (expecting === before) expecting = null
        }, 6000)
    } catch (error) {
      if (expecting === before) expecting = null
      ctx.toast.show({ title: "jj-graph did not run it", description: failure(error), variant: "error", duration: 10_000 })
    } finally {
      setBusy(false)
      refocus()
    }
  }

  async function stepPlan(action: V.PlanAction) {
    const value = live()
    if (action === "discard") {
      const steps = value?.dry.steps.length ?? 0
      const sure = await ctx.dialogs.confirm({
        title: "Discard the dry run?",
        description:
          steps > 0
            ? `Its ${steps} step${steps === 1 ? "" : "s"}, the agent's included, are forgotten. The repository stays as it is.`
            : "The undone steps are forgotten. The repository stays as it is.",
        confirm: "Discard",
        danger: true,
      })
      refocus()
      if (!sure) return
    }
    if (busy()) return
    setBusy(true)
    try {
      const result = (await rpc().plan({ action }, where())) as PlanResult
      if (action === "apply") {
        const undo = result.undo
        ctx.toast.show({
          title: result.message,
          description: "The working copy is up to date.",
          variant: "success",
          duration: 15_000,
          ...(undo ? { actions: [{ label: "Undo", run: () => void undoApply(undo) }] } : {}),
        })
      }
    } catch (error) {
      ctx.toast.show({ title: "jj-graph did not do it", description: failure(error), variant: "error", duration: 10_000 })
    } finally {
      setBusy(false)
      refocus()
    }
  }

  async function undoApply(undo: ApplyUndo) {
    try {
      await rpc().undoApply({ op: undo.op, before: undo.before }, where())
      ctx.toast.show({ title: "Undid the apply; everything else stays as it is.", variant: "success" })
    } catch (error) {
      ctx.toast.show({ title: "Cannot undo the apply", description: failure(error), variant: "error" })
    }
  }

  async function copy(text: string) {
    await ctx.system.copy(text)
    ctx.toast.show({ title: "Copied", description: text.slice(0, 120), duration: 2500 })
  }

  function text(options: Omit<Parameters<typeof TextDialog>[0], "ctx" | "dialog">) {
    ctx.dialogs.open((dialog) => <TextDialog ctx={ctx} dialog={dialog} {...options} />)
  }

  async function renameBookmark(name: string) {
    const next = await ctx.dialogs.prompt({ title: `Rename bookmark ${name}`, value: name, submit: "Dry run" })
    refocus()
    if (next?.trim() && next.trim() !== name) void run({ args: A.renameBookmark(name, next.trim()) })
  }

  /** What an emitted `act` means: one dry-run step, after any question it needs. */
  async function act(event: { action: A.ActionID; key: string; target?: string; name?: string; at: string | null }) {
    const node = byKey().get(event.key)
    if (!node) return
    const target = event.target === undefined ? undefined : byKey().get(event.target)
    const at = event.at ?? undefined
    switch (event.action) {
      case "describe":
        return text({
          title: `Describe ${M.short(node.change)}`,
          value: node.description.trimEnd(),
          placeholder: "What the change does, then a blank line and why",
          multiline: true,
          preview: (message) => A.display(A.describe(node, message)),
          onSubmit: (message) => void run({ args: A.describe(node, message) }),
        })
      case "bookmark": {
        const name = await ctx.dialogs.prompt({
          title: `Bookmark on ${M.short(node.change)}`,
          description: "Creates the bookmark here, or moves an existing one here.",
          placeholder: "bookmark-name",
          submit: "Dry run",
        })
        refocus()
        if (name?.trim()) void run({ args: A.setBookmark(name.trim(), node) })
        return
      }
      case "split":
        ctx.dialogs.open((dialog) => (
          <SplitDialog
            ctx={ctx}
            dialog={dialog}
            node={node}
            onSubmit={(message, paths) => void run({ args: A.split(node, message, paths) }, { creates: true })}
          />
        ))
        return
      case "diff":
        ctx.dialogs.open((dialog) => (
          <DiffDialog
            ctx={ctx}
            dialog={dialog}
            node={node}
            load={async (mode) => ((await rpc().show({ rev: node.id, mode, ...(at ? { at } : {}) }, where())) as { text: string }).text}
          />
        ))
        return
      case "evolog":
        ctx.dialogs.open((dialog) => (
          <EvologDialog
            ctx={ctx}
            dialog={dialog}
            node={node}
            now={now()}
            restorable={!at && !node.immutable}
            load={async () => ((await rpc().evolog({ rev: node.id, ...(at ? { at } : {}) }, where())) as { versions: Version[] }).versions}
            onRestore={(version) => void run({ args: A.restoreVersion(version.commit, node) })}
          />
        ))
        return
      case "move": {
        if (!target) return
        const choices = A.moveChoices(node, target, situation())
        if (choices.length === 0) return void ctx.toast.show({ title: "Nothing can move there" })
        const args = await ctx.dialogs.select({
          title: `${M.short(node.change)} → ${M.short(target.change)} ${M.title(target.description)}`,
          placeholder: "How should it move?",
          options: choices.map((choice) => ({
            title: choice.title,
            description: `${choice.detail ? `${choice.detail}  ` : ""}${A.display(choice.args)}`,
            value: choice.args,
          })),
        })
        refocus()
        if (args) void run({ args }, { creates: args[0] === "duplicate" })
        return
      }
      case "merge":
      case "squash-into":
      case "bookmark-move": {
        if (!target) return
        const args = A.pickCommand(event.action, node, target, event.name)
        if (!args) return void ctx.toast.show({ title: "That cannot be the destination" })
        return void run({ args }, { creates: CREATES.has(event.action) })
      }
      default: {
        const args = A.command(event.action, node)
        if (args) void run({ args }, { creates: CREATES.has(event.action) })
      }
    }
  }

  /** Carry out a menu entry for a change. */
  function intent(value: A.Intent, node: M.Node) {
    switch (value.kind) {
      case "act":
        view.send({ type: "SELECT", key: M.rowKey(node) })
        view.send({ type: "ACT", action: value.action, ...(value.name ? { name: value.name } : {}) })
        return
      case "run":
        return void run({ args: value.args })
      case "rename":
        return void renameBookmark(value.name)
      case "copy":
        return void copy(value.text)
    }
  }

  const keyChips = (key: string) => ctx.keybinds.keys(key.length === 1 && /[A-Z]/.test(key) ? `shift+${key.toLowerCase()}` : key)

  /** The change's operations as the app's own menu, grouped. */
  function menuEntries(node: M.Node): UiMenuEntry[] {
    const entries = A.menu(node, situation())
    const groups = new Map<string, UiMenuItem[]>()
    for (const entry of entries) {
      const key = entry.intent.kind === "act" ? A.action(entry.intent.action).key : undefined
      const item: UiMenuItem = {
        label: entry.title,
        ...(key ? { keys: keyChips(key) } : {}),
        onSelect: () => intent(entry.intent, node),
      }
      groups.set(entry.group, [...(groups.get(entry.group) ?? []), item])
    }
    return [...groups].map(([label, list]) => ({ type: "group" as const, label, items: list }))
  }

  async function palette(key: string) {
    const node = byKey().get(key)
    if (!node) return
    const entries = A.menu(node, situation())
    const entry = await ctx.dialogs.select({
      title: `${M.short(node.change)} · ${M.title(node.description)}`,
      placeholder: "Search the operations",
      options: entries.map((candidate) => ({
        title: candidate.title,
        value: candidate,
        group: candidate.group,
        ...(candidate.detail ? { description: candidate.detail } : {}),
      })),
    })
    refocus()
    if (entry) intent(entry.intent, node)
  }

  async function command() {
    const line = await ctx.dialogs.prompt({
      title: "Dry-run a jj command",
      description:
        "It runs on top of the plan and changes nothing until you apply. Interactive commands, --ignore-immutable and anything with effects outside the repository (git push) are refused.",
      placeholder: "rebase -s xyz -o main",
      submit: "Dry run",
    })
    refocus()
    if (line?.trim()) void run({ command: line.trim() }, { creates: true })
  }

  function chooseRevset() {
    ctx.dialogs.open((dialog) => (
      <RevsetDialog
        ctx={ctx}
        dialog={dialog}
        value={revset()}
        fallback={state()?.defaultRevset ?? "builtin_log()"}
        onSubmit={(value) => {
          setRevset(value)
          graph.source().send({ type: "REFRESH" })
          refocus()
        }}
      />
    ))
  }

  view.on("copy", (event) => {
    const value = rows()[event.section].find((row) => row.key === event.key)?.copy
    if (value) void copy(value)
  })
  view.on("scroll", (event) => detail?.scrollBy({ top: 40 * event.by }))
  view.on("refresh", refresh)
  view.on("act", (event) => void act(event))
  view.on("palette", (event) => void palette(event.key))
  view.on("plan", (event) => void stepPlan(event.action))
  view.on("prompt", (event) => (event.kind === "command" ? void command() : chooseRevset()))
  view.on("restore", (event) => void run({ args: A.restoreOperation(event.op.slice(0, 16)) }))

  // ---------------------------------------------------------------- keys and pointer

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.ctrlKey || event.metaKey || event.altKey) return
    // A focused control keeps its own keys: Space presses a button.
    const target = event.target as HTMLElement | null
    if (target !== root && target?.closest("button, input, textarea, select, a, [contenteditable]")) return
    const binding = V.bindings(snapshot()).find((candidate) => candidate.gui.includes(event.key))
    if (!binding || !snapshot().can(binding.event)) return
    event.preventDefault()
    event.stopPropagation()
    view.send(binding.event)
  }

  // Dragging a change is a pick by pointer: the row under it is the destination.
  let press: { key: string; x: number; y: number; pointer: number } | null = null
  let dragging = false
  let swallow = false
  let lastY = 0
  let frame = 0
  const [ghost, setGhost] = createSignal<{ x: number; y: number } | null>(null)
  const rowUnder = (x: number, y: number) =>
    (document.elementFromPoint(x, y)?.closest("[data-key]") as HTMLElement | null)?.dataset.key
  const autoscroll = () => {
    if (!dragging || !scroller) return
    const box = scroller.getBoundingClientRect()
    const edge = 40
    const speed = lastY < box.top + edge ? -(box.top + edge - lastY) / 3 : lastY > box.bottom - edge ? (lastY - box.bottom + edge) / 3 : 0
    if (speed !== 0) scroller.scrollBy({ top: speed })
    frame = requestAnimationFrame(autoscroll)
  }
  const endDrag = () => {
    press = null
    dragging = false
    setGhost(null)
    cancelAnimationFrame(frame)
  }
  onCleanup(() => cancelAnimationFrame(frame))

  const onRowPointerDown = (key: string, event: PointerEvent) => {
    swallow = false
    if (event.button !== 0) return
    press = { key, x: event.clientX, y: event.clientY, pointer: event.pointerId }
  }
  const onPointerMove = (event: PointerEvent) => {
    if (!press || event.pointerId !== press.pointer) return
    if (!dragging) {
      if (Math.hypot(event.clientX - press.x, event.clientY - press.y) < 6) return
      const context = snapshot().context
      if (!snapshot().matches({ mode: "normal" }) || context.section !== "graph" || !context.allowed[press.key]?.includes("move")) {
        press = null
        return
      }
      view.send({ type: "SELECT", key: press.key })
      view.send({ type: "ACT", action: "move" })
      if (!snapshot().matches({ mode: "pick" })) {
        press = null
        return
      }
      dragging = true
      scroller?.setPointerCapture(event.pointerId)
      frame = requestAnimationFrame(autoscroll)
    }
    lastY = event.clientY
    setGhost({ x: event.clientX, y: event.clientY })
    const key = rowUnder(event.clientX, event.clientY)
    if (key) view.send({ type: "HOVER", key })
  }
  const onPointerUp = (event: PointerEvent) => {
    if (!press || event.pointerId !== press.pointer) return
    const was = dragging
    endDrag()
    if (!was) return
    swallow = true
    const key = rowUnder(event.clientX, event.clientY)
    if (key && snapshot().matches({ mode: "pick" })) view.send({ type: "PICK", key })
    // Dropped where nothing can go: nothing moves.
    if (snapshot().matches({ mode: "pick" })) view.send({ type: "BACK" })
    refocus()
  }
  const onPointerCancel = (event: PointerEvent) => {
    if (!press || event.pointerId !== press.pointer) return
    const was = dragging
    endDrag()
    if (was && snapshot().matches({ mode: "pick" })) view.send({ type: "BACK" })
  }

  const onRowClick = (key: string) => {
    if (swallow) {
      swallow = false
      return
    }
    view.send({ type: "PICK", key })
    refocus()
  }
  const onRowMenu = (key: string, event: MouseEvent) => {
    event.preventDefault()
    view.send({ type: "SELECT", key })
    view.send({ type: "PALETTE" })
  }

  // ---------------------------------------------------------------- what the panel says

  const badge = () => V.badge(snapshot())
  const hints = createMemo(() => {
    if (badge() === "PROMPT") {
      const toggle = ctx.keybinds.keybind(`${ctx.id}.open`)
      return [
        { keys: ["Click"] as readonly string[], label: "focus this panel", enabled: true, title: "" },
        ...(toggle.length ? [{ keys: toggle, label: "toggle panel", enabled: true, title: "" }] : []),
      ]
    }
    return V.hints(snapshot()).map((hint) => ({
      keys:
        hint.hint === "⏎"
          ? ctx.keybinds.keys("enter")
          : hint.hint === "esc"
            ? ctx.keybinds.keys("escape")
            : hint.hint === "space" || hint.hint.startsWith("shift+")
              ? ctx.keybinds.keys(hint.hint)
              : [hint.hint],
      label: hint.label,
      enabled: hint.enabled,
      title: hint.binding.title,
    }))
  })
  const tabTone = (id: V.SectionID): M.Tone | undefined => {
    const value = summary()
    if (!value) return undefined
    if (id === "plan") return value.plan.stale ? "warn" : value.plan.active ? "busy" : undefined
    if (id === "jjr") return value.diagnostics.errors ? "error" : value.diagnostics.warnings ? "warn" : undefined
    if (id === "graph") return value.conflicted ? "error" : value.divergent ? "warn" : undefined
    if (id === "ci") return ci()?.features.some((feature) => feature.stage === "blocked") ? "error" : undefined
    return undefined
  }
  /** Show a change in the Graph section, as from a feature's card. */
  const showInGraph = (key: string) => {
    if (!byKey().has(key))
      return void ctx.toast.show({ title: "The graph does not draw that change", description: "Its revset leaves it out; change it with / to see the change." })
    view.send({ type: "SHOW", section: "graph" })
    view.send({ type: "SELECT", key })
    refocus()
  }
  const status = () => {
    const source = graph.snapshot()
    const value = source.context.state
    if (section() === "ci" && ci()) return `${F.tally(ci()!)}${value?.dry.active ? " · previewing the dry run" : ""}`
    if (value) return M.heading(value)
    if (source.matches("unavailable")) return `jj-graph is unavailable: ${source.context.reason}`
    if (source.matches("failed")) return source.context.error ?? "jj-graph failed."
    if (source.matches("absent")) return "jj-graph is not running for this directory."
    return "Loading…"
  }
  const loading = () => busy() || graph.snapshot().hasTag("busy") || ciSource.snapshot().hasTag("busy") || past.loading
  const name = () => props.session.directory.split("/").filter(Boolean).at(-1) ?? props.session.directory

  // The plan bar: the dry run and what it would do, while one is open or can be redone.
  const plan = createMemo(() => {
    const value = live()
    if (!value || viewing()) return undefined
    const { steps, redo, stale } = value.dry
    if (steps.length === 0 && redo.length === 0) return undefined
    const present = new Set(value.nodes.map((node) => node.change))
    const gone = value.baseline ? Object.keys(value.baseline).filter((change) => !present.has(change)).length : 0
    const conflicts = value.nodes.filter((node) => node.conflict).length
    return { steps: steps.length, redo: redo.length, stale, last: steps.at(-1)?.label, gone, conflicts }
  })
  const viewed = createMemo(() => {
    const op = viewing()
    return op ? live()?.ops.find((candidate) => candidate.id === op) : undefined
  })
  const pickText = createMemo(() => {
    const current = pick()
    if (!current) return undefined
    const source = byKey().get(current.source)
    const target = current.target === null ? undefined : byKey().get(current.target)
    const what = current.name ? `bookmark ${current.name}` : source ? `${M.short(source.change)}` : ""
    return {
      verb: VERBS[current.action] ?? "Pick",
      what,
      where: target ? `${M.short(target.change)} ${M.title(target.description)}` : undefined,
    }
  })
  /** A plan, jjr or ops row as the list shows it: what it is first, then the quieter facts. */
  const listItem = (id: V.SectionID, row: M.Row, position: number) => {
    const value = state()
    const glyph = row.glyph ?? M.glyph[row.tone]
    if (id === "ops") {
      const op = value?.ops[position]
      if (!op) return { glyph, label: row.label, detail: row.detail }
      const head = op.id === value?.head
      return {
        glyph: head ? "●" : op.snapshot ? "·" : "○",
        label: op.description,
        detail: `${M.short(op.id, 12)} · ${head ? "now" : `${M.ago(op.time, now())} ago`}${op.snapshot ? " · snapshot" : ""}`,
        quiet: op.snapshot,
      }
    }
    if (id === "jjr") {
      const diagnostic = value?.jjr.diagnostics[position]
      if (!diagnostic) return { glyph, label: row.label, detail: row.detail }
      return {
        glyph,
        label: diagnostic.message,
        detail: `${diagnostic.code}${diagnostic.suggestedArgs ? " · a fix can be dry-run (⏎)" : ""}`,
      }
    }
    if (id === "plan") {
      const steps = value?.dry.steps ?? []
      const offset = value?.dry.stale ? 1 : 0
      const step = steps[position - offset]
      const output = step?.output.split("\n").find((line) => line.trim())
      return { glyph, label: row.label, detail: output, quiet: row.key.startsWith("redo-") }
    }
    return { glyph, label: row.label, detail: row.detail }
  }

  const selectedNode = createMemo(() => {
    const key = selectedKey()
    return section() === "graph" && key !== undefined ? byKey().get(key) : undefined
  })

  return (
    <div
      ref={root}
      class="jjg"
      tabindex="0"
      data-scheme={ctx.appearance.mode()}
      classList={{ "is-dry": !!plan() && !viewing(), "is-past": !!viewing(), "is-picking": !!pick(), "is-dragging": !!ghost() }}
      style={{ "--jjg-mono": ctx.appearance.font("mono") }}
      onKeyDown={onKeyDown}
      onFocusIn={() => view.send({ type: "FOCUS" })}
      onFocusOut={(event) => {
        if (!root?.contains(event.relatedTarget as Node | null)) view.send({ type: "BLUR" })
      }}
    >
      <header class="jjg-head">
        <strong class="jjg-name">{name()}</strong>
        <button type="button" class="jjg-revset" title="Draw another revset ( / )" onClick={() => chooseRevset()}>
          {revset() || state()?.defaultRevset || "…"}
        </button>
        <span class="jjg-status" title={status()}>
          {status()}
        </span>
        <Show when={loading()}>
          <ctx.ui.Loader size="small" class="jjg-loader" />
        </Show>
        <ctx.ui.Tooltip value="Dry-run any jj command" keys={[":"]}>
          <ctx.ui.IconButton icon="console" label="Dry-run a jj command" size="small" onClick={() => void command()} />
        </ctx.ui.Tooltip>
        <ctx.ui.Tooltip value="Read the repository again" keys={["r"]}>
          <ctx.ui.IconButton icon="refresh" label="Refresh" size="small" onClick={refresh} />
        </ctx.ui.Tooltip>
      </header>
      <nav class="jjg-tabs" aria-label="Sections">
        <For each={V.SECTIONS}>
          {(id, position) => (
            <button
              type="button"
              classList={{ "jjg-tab": true, "jjg-tab-on": section() === id }}
              aria-pressed={section() === id}
              onClick={() => {
                view.send({ type: "SHOW", section: id })
                refocus()
              }}
            >
              <span class="jjg-tab-key">{position() + 1}</span>
              {V.TITLES[id]}
              <Show when={id === "plan" && (summary()?.plan.steps.length ?? 0) > 0}>
                <span class="jjg-tab-count">{summary()?.plan.steps.length}</span>
              </Show>
              <Show when={tabTone(id)}>
                {(tone) => <span class={`jjg-tab-dot jjg-tone-${tone()}`} role="img" aria-label={TONES[tone()]} title={TONES[tone()]} />}
              </Show>
            </button>
          )}
        </For>
      </nav>

      <Show when={viewing()}>
        <div class="jjg-bar jjg-bar-past" role="status">
          <div class="jjg-bar-text">
            <span class="jjg-bar-badge">History</span>
            <span class="jjg-bar-line">
              {viewed()?.description ?? M.short(viewing() ?? "", 12)}
              <Show when={viewed()}>{(op) => <span class="jjg-bar-muted"> · {M.ago(op().time, now())} ago</span>}</Show>
            </span>
          </div>
          <ctx.ui.Button size="small" variant="ghost" onClick={() => view.send({ type: "NOW" })}>
            Now
          </ctx.ui.Button>
          <ctx.ui.Button size="small" onClick={() => view.send({ type: "RESTORE" })}>
            Restore here
          </ctx.ui.Button>
        </div>
      </Show>
      <Show when={plan()}>
        {(bar) => (
          <div class="jjg-bar jjg-bar-dry" classList={{ "is-stale": !!bar().stale }} role="status">
            <button
              type="button"
              class="jjg-bar-text"
              title="Show the plan's steps"
              onClick={() => {
                view.send({ type: "SHOW", section: "plan" })
                refocus()
              }}
            >
              <span class="jjg-bar-badge">
                {bar().steps > 0 ? `Dry run · ${bar().steps} step${bar().steps === 1 ? "" : "s"}` : "Dry run undone"}
                <Show when={bar().gone > 0}>
                  <span class="jjg-bar-muted"> · {bar().gone} gone</span>
                </Show>
                <Show when={bar().conflicts > 0}>
                  <span class="jjg-bar-warn" title="jj records conflicts in the change: you can apply and resolve later">
                    {" "}
                    · {bar().conflicts} conflicted
                  </span>
                </Show>
              </span>
              <span class="jjg-bar-line" classList={{ "is-warn": !!bar().stale }}>
                {bar().stale ?? bar().last ?? "Redo puts the steps back."}
              </span>
            </button>
            <ctx.ui.Tooltip value="Undo the last step" keys={["u"]}>
              <ctx.ui.Button size="small" variant="ghost" disabled={bar().steps === 0} onClick={() => void stepPlan("undo")}>
                Undo
              </ctx.ui.Button>
            </ctx.ui.Tooltip>
            <Show when={bar().redo > 0}>
              <ctx.ui.Tooltip value="Redo the step undone last" keys={keyChips("U")}>
                <ctx.ui.Button size="small" variant="ghost" onClick={() => void stepPlan("redo")}>
                  Redo
                </ctx.ui.Button>
              </ctx.ui.Tooltip>
            </Show>
            <ctx.ui.Tooltip value="Discard the plan" keys={keyChips("X")}>
              <ctx.ui.Button size="small" variant="ghost" onClick={() => void stepPlan("discard")}>
                Discard
              </ctx.ui.Button>
            </ctx.ui.Tooltip>
            <ctx.ui.Tooltip value="Apply: jj op integrate, then update the working copy" keys={keyChips("A")}>
              <ctx.ui.Button
                size="small"
                variant="contrast"
                disabled={bar().steps === 0 || !!bar().stale}
                busy={busy()}
                onClick={() => void stepPlan("apply")}
              >
                Apply
              </ctx.ui.Button>
            </ctx.ui.Tooltip>
          </div>
        )}
      </Show>
      <Show when={pickText()}>
        {(text) => (
          <div class="jjg-bar jjg-bar-pick" role="status">
            <div class="jjg-bar-text">
              <span class="jjg-bar-badge">
                {text().verb} {text().what}
              </span>
              <span class="jjg-bar-line">
                {text().where ? `onto ${text().where}` : "Pick a destination: j/k, or click or drop on a change."}
              </span>
            </div>
            <ctx.ui.Button size="small" variant="ghost" onClick={() => view.send({ type: "BACK" })}>
              Cancel
            </ctx.ui.Button>
          </div>
        )}
      </Show>

      <Show
        when={snapshot().matches({ mode: "detail" })}
        fallback={
          <div
            ref={scroller}
            class="jjg-list"
            classList={{ "jjg-list-graph": section() === "graph", "jjg-list-ci": section() === "ci" }}
            role="listbox"
            aria-label={V.TITLES[section()]}
            onPointerMove={onPointerMove}
            onPointerUp={onPointerUp}
            onPointerCancel={onPointerCancel}
          >
            <Show when={list().length > 0} fallback={<p class="jjg-empty">{state() ? EMPTY[section()] : status()}</p>}>
              <Show when={section() === "ci"}>
                <Features
                  ctx={ctx}
                  features={ci()?.features ?? []}
                  selected={selectedKey()}
                  now={now()}
                  onSelect={(key) => {
                    view.send({ type: "SELECT", key })
                    if (!(document.activeElement instanceof HTMLButtonElement)) refocus()
                  }}
                  onShow={showInGraph}
                  onCopy={(text) => void copy(text)}
                />
              </Show>
              <Show
                when={section() === "graph"}
                fallback={
                  <For each={section() === "ci" ? [] : list()}>
                    {(row, position) => {
                      const item = () => listItem(section(), row, position())
                      return (
                        <div
                          role="option"
                          data-row={position()}
                          aria-selected={position() === index()}
                          class={`jjg-item jjg-item-${section()}`}
                          classList={{ "jjg-item-on": position() === index(), "is-quiet": item().quiet }}
                          onClick={() => {
                            view.send({ type: "PICK", key: row.key })
                            refocus()
                          }}
                        >
                          <span class={`jjg-item-glyph jjg-tone-${row.tone}`} aria-hidden="true">
                            {item().glyph}
                          </span>
                          <span class="jjg-item-body">
                            <span class="jjg-item-label">{item().label}</span>
                            <Show when={item().detail}>
                              <span class="jjg-item-detail">{item().detail}</span>
                            </Show>
                          </span>
                        </div>
                      )
                    }}
                  </For>
                }
              >
                <Graph
                  items={items()}
                  placement={placement()}
                  selected={selectedKey()}
                  pick={pick()}
                  rewound={state()?.rewound ?? false}
                  past={viewing() !== null}
                  now={now()}
                  menu={(item) => (
                    <ctx.ui.Menu label={`Operations on ${M.short(item.node.change)}`} items={menuEntries(item.node)} placement="bottom-end" />
                  )}
                  onRowClick={onRowClick}
                  onRowMenu={onRowMenu}
                  onRowPointerDown={onRowPointerDown}
                />
              </Show>
            </Show>
            <Show when={state()?.truncated && section() === "graph"}>
              <p class="jjg-empty">The graph stops at 400 revisions. Narrow the revset ( / ) to see the rest.</p>
            </Show>
          </div>
        }
      >
        <div ref={detail} class="jjg-detail">
          <Show
            when={selectedNode()}
            fallback={
              <>
                <h3 class="jjg-detail-title">{selected()?.label}</h3>
                <pre class="jjg-detail-text">{selected()?.lines.join("\n")}</pre>
                <SectionDetailActions />
              </>
            }
          >
            {(node) => <ChangeDetail node={node()} />}
          </Show>
        </div>
      </Show>

      <footer class="jjg-hints">
        <span classList={{ "jjg-mode": true, [`jjg-mode-${badge().toLowerCase()}`]: true }}>{badge()}</span>
        <For each={hints()}>
          {(hint) => (
            <span classList={{ "jjg-hint": true, "jjg-hint-off": !hint.enabled }} title={hint.title}>
              <ctx.ui.Keybind keys={hint.keys} />
              <span class="jjg-hint-label">{hint.label}</span>
            </span>
          )}
        </For>
      </footer>
      <Show when={ghost()}>
        {(at) => (
          <div class="jjg-ghost" style={{ translate: `${at().x + 14}px ${at().y + 10}px` }} aria-hidden="true">
            {pickText()?.where ? `→ ${pickText()?.where}` : `Move ${pickText()?.what ?? ""}`}
          </div>
        )}
      </Show>
    </div>
  )

  /** A change, opened: everything about it, and every operation that applies to it. */
  function ChangeDetail(detailProps: { node: M.Node }) {
    const node = () => detailProps.node
    const value = () => state()
    const status = () => (value() ? M.planStatus(value()!, node()) : null)
    const was = () => value()?.baseline?.[node().change]
    const body = () => node().description.split("\n").slice(1).join("\n").trim()
    const parents = () => node().parents.map((id) => ({ id, node: state()?.nodes.find((candidate) => candidate.id === id) }))
    const actions = () => A.availableFor(node(), situation()).filter((id) => id !== "bookmark-move")
    const goTo = (target: M.Node) => {
      view.send({ type: "BACK" })
      view.send({ type: "SELECT", key: M.rowKey(target) })
    }
    return (
      <div class="jjg-change">
        <h3 class="jjg-detail-title">{M.title(node().description)}</h3>
        <div class="jjg-change-chips">
          <Show when={node().wc}>
            <span class="jjg-chip jjg-chip-wc">@ working copy</span>
          </Show>
          <Show when={node().immutable}>
            <span class="jjg-chip">immutable</span>
          </Show>
          <Show when={node().conflict}>
            <span class="jjg-chip jjg-chip-flag">conflict</span>
          </Show>
          <Show when={node().divergent}>
            <span class="jjg-chip jjg-chip-warn">divergent</span>
          </Show>
          <Show when={status()}>{(value) => <span class="jjg-chip jjg-chip-plan">{value() === "edited" ? "rewritten by the plan" : value() === "new" ? "made by the plan" : "auto-rebased"}</span>}</Show>
          <For each={node().bookmarks}>{(bookmark) => <span class="jjg-chip jjg-chip-bm">{bookmark.name}</span>}</For>
          <For each={node().tags}>{(tag) => <span class="jjg-chip jjg-chip-tag">{tag}</span>}</For>
        </div>
        <dl class="jjg-facts">
          <dt>change</dt>
          <dd>
            <span class="jjg-cid">
              <b>{node().change.slice(0, node().prefix.length)}</b>
              {node().change.slice(node().prefix.length)}
            </span>
          </dd>
          <dt>commit</dt>
          <dd>
            <code>{node().id}</code>
            <Show when={was() && was() !== node().id}>
              <span class="jjg-facts-was"> was {M.short(was()!, 12)}</span>
            </Show>
          </dd>
          <dt>author</dt>
          <dd>
            {node().author} · {M.ago(node().time, now())} ago
          </dd>
          <Show when={parents().length > 0}>
            <dt>{parents().length === 1 ? "parent" : "parents"}</dt>
            <dd class="jjg-facts-links">
              <For each={parents()}>
                {(parent) => (
                  <Show when={parent.node} fallback={<code>{M.short(parent.id)}</code>}>
                    {(drawn) => (
                      <button type="button" class="jjg-link" onClick={() => goTo(drawn())}>
                        {M.short(drawn().change)} {M.title(drawn().description)}
                      </button>
                    )}
                  </Show>
                )}
              </For>
            </dd>
          </Show>
          <Show when={!node().immutable}>
            <dt>files</dt>
            <dd>{node().empty ? "none: the change is empty" : `${node().files}`}</dd>
          </Show>
        </dl>
        <Show when={body()}>
          <pre class="jjg-detail-text">{body()}</pre>
        </Show>
        <Show when={node().paths.length > 0}>
          <ul class="jjg-paths">
            <For each={node().paths}>{(path) => <li>{path}</li>}</For>
          </ul>
        </Show>
        <div class="jjg-change-actions">
          <For each={actions()}>
            {(id) => {
              const info = A.action(id)
              return (
                <ctx.ui.Button
                  size="small"
                  variant={info.danger ? "danger" : "neutral"}
                  onClick={() => {
                    view.send({ type: "BACK" })
                    view.send({ type: "ACT", action: id })
                  }}
                >
                  {info.label}
                </ctx.ui.Button>
              )
            }}
          </For>
        </div>
      </div>
    )
  }

  /** The plan, jjr and ops sections' rows, opened: what can be done from there. */
  function SectionDetailActions() {
    const diagnostic = () => {
      if (section() !== "jjr") return undefined
      const position = rows().jjr.findIndex((row) => row.key === selectedKey())
      return position < 0 ? undefined : state()?.jjr.diagnostics[position]
    }
    const op = () => (section() === "ops" ? selectedKey() : undefined)
    return (
      <div class="jjg-change-actions">
        <Show when={diagnostic()?.suggestedArgs}>
          {(args) => (
            <ctx.ui.Button size="small" onClick={() => void run({ args: args() })}>
              Dry-run the fix
            </ctx.ui.Button>
          )}
        </Show>
        <Show when={op() && op() !== state()?.ops[0]?.id}>
          <ctx.ui.Button
            size="small"
            onClick={() => {
              view.send({ type: "BACK" })
              view.send({ type: "LOOK" })
            }}
          >
            Look at the graph here
          </ctx.ui.Button>
          <ctx.ui.Button size="small" onClick={() => void run({ args: A.restoreOperation((op() ?? "").slice(0, 16)) })}>
            Restore to here
          </ctx.ui.Button>
          <ctx.ui.Button size="small" variant="ghost" onClick={() => void run({ args: A.revertOperation((op() ?? "").slice(0, 16)) })}>
            Revert this operation
          </ctx.ui.Button>
        </Show>
      </div>
    )
  }
}

