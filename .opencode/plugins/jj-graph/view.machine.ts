// xstate-version: 6
//
// The jj graph panel's statechart: whether the panel has the keyboard, which
// mode it is in, which section it shows and which row is selected. The desktop
// app (gui.tsx) and the TUI (tui.tsx) both run it, one actor per panel.
//
// Each mode state carries its own name and keys in `meta`, so the mode line
// and the hint line are read from the state the panel is in, and a key is
// shown enabled exactly when the machine would take its event.
//
// The cursor follows a row's key (a change id, a step, an operation), not its
// position: when the agent's dry run adds a change above the selection, the
// selection stays on the change it was on, and an open detail keeps showing
// the row it was opened on. If that row goes away, the detail closes.
//
// In the desktop app the graph also acts. A key runs a jj operation on the
// selected change (`act`); an operation that needs a second change, a move or
// a squash into another change, first asks for it (PICK); the dry-run plan can
// be stepped, applied and discarded (`plan`); and the graph can be looked at as
// an earlier operation left it (HISTORY). The machine decides what may run and
// on which change; the panel runs it, as one more step of the dry-run plan.
// The TUI declares none of these keys.
import { setup, types } from "xstate"
import { ACTIONS, type ActionID } from "./actions"

export type SectionID = "graph" | "plan" | "jjr" | "ops" | "ci"
export const SECTIONS: readonly SectionID[] = ["graph", "plan", "jjr", "ops", "ci"]
export const TITLES: Readonly<Record<SectionID, string>> = { graph: "Graph", plan: "Plan", jjr: "jjr", ops: "Ops", ci: "CI" }

/**
 * Where the panel is drawn: the desktop app's side region, the TUI's session
 * panel, or the TUI screen it takes outside a session. Only the TUI closes the
 * view with a key, and only its session panel can go full screen.
 */
export type Surface = "gui" | "panel" | "screen"

export type Rows = Readonly<Record<SectionID, readonly string[]>>
const NO_ROWS: Rows = { graph: [], plan: [], jjr: [], ops: [], ci: [] }

export type PlanAction = "undo" | "redo" | "apply" | "discard"
export type PromptKind = "command" | "revset"

/** What the dry-run plan allows: steps to undo, undone steps to redo, and whether it still applies. */
export interface PlanFacts {
  readonly steps: number
  readonly redo: number
  readonly stale: boolean
}
const NO_PLAN: PlanFacts = { steps: 0, redo: 0, stale: false }

/** An operation waiting for its second change. */
export interface Pick {
  readonly action: ActionID
  /** The change it acts on. */
  readonly source: string
  /** The bookmark a bookmark move moves. */
  readonly name?: string
  /** The destination so far. */
  readonly target: string | null
}

export interface ViewContext {
  readonly surface: Surface
  readonly section: SectionID
  /** Each section's row keys, top to bottom. */
  readonly rows: Rows
  /** Each section's selected row key; a section without one selects its first row. */
  readonly cursor: Readonly<Partial<Record<SectionID, string>>>
  /** The working copy's row, when the graph draws it. */
  readonly wc: string | null
  /** The operations each graph row allows (desktop app). */
  readonly allowed: Readonly<Record<string, readonly ActionID[]>>
  /** The graph rows that can still be rewritten: where a squash may go. */
  readonly mutable: readonly string[]
  readonly plan: PlanFacts
  /** PICK's operation and destination. */
  readonly pick: Pick | null
  /** The operation HISTORY shows. */
  readonly viewing: string | null
}

/** The rows changed: each section's row keys, the working copy's, and (desktop app) what the graph allows. */
export interface RowsEvent {
  readonly type: "ROWS"
  readonly rows: Rows
  readonly wc: string | null
  readonly allowed?: Readonly<Record<string, readonly ActionID[]>>
  readonly mutable?: readonly string[]
  readonly plan?: PlanFacts
}

export type ViewEvent =
  | { type: "FOCUS" }
  | { type: "BLUR" }
  | RowsEvent
  | { type: "MOVE"; by: number }
  | { type: "FIRST" }
  | { type: "LAST" }
  | { type: "PICK"; key: string }
  | { type: "NEXT_SECTION" }
  | { type: "PREV_SECTION" }
  | { type: "SHOW"; section: SectionID }
  | { type: "OPEN" }
  | { type: "BACK" }
  | { type: "SCROLL"; by: number }
  | { type: "COPY" }
  | { type: "REFRESH" }
  | { type: "FULLSCREEN" }
  | { type: "CLOSE" }
  | { type: "ACT"; action: ActionID; name?: string }
  | { type: "PALETTE" }
  | { type: "PLAN"; action: PlanAction }
  | { type: "PROMPT"; kind: PromptKind }
  | { type: "SELECT"; key: string }
  | { type: "WC" }
  | { type: "HOVER"; key: string }
  | { type: "CHOOSE" }
  | { type: "TRAVEL"; by: number }
  | { type: "LOOK" }
  | { type: "NOW" }
  | { type: "RESTORE" }

/** A key and the event it sends; each mode state lists its keys in `meta.keys`. */
export interface Binding {
  readonly event: ViewEvent
  /** `KeyboardEvent.key` values, for the desktop app. */
  readonly gui: readonly string[]
  /** An OpenTUI bind string, for the TUI. */
  readonly tui: string
  /** The TUI command title, and the desktop app's tooltip. */
  readonly title: string
  /** Shown in the hint line as `hint label`; a key without one shares another's, as k shares j/k. */
  readonly hint?: string
  readonly label?: string
  /** The surfaces that have the key; all of them when absent. */
  readonly surfaces?: readonly Surface[]
  /** Left out of the hint line while the machine would refuse it, rather than shown dimmed. */
  readonly optional?: true
}

/** What each mode state declares: the name the mode line shows and the keys that work in it. */
export interface ModeMeta {
  readonly mode: "NORMAL" | "DETAIL" | "PICK" | "HISTORY"
  readonly keys: readonly Binding[]
}

const GUI: readonly Surface[] = ["gui"]
/** How a capital letter reads in the hint line: with its Shift. */
const typed = (key: string) => (/^[A-Z]$/.test(key) ? `shift+${key.toLowerCase()}` : key)
/** The graph keys the hint line names; the action menu (space) lists the rest. */
const HINTED: ReadonlySet<ActionID> = new Set(["new", "edit", "describe", "move", "squash", "abandon"])

const MOVES: readonly Binding[] = [
  { event: { type: "MOVE", by: 1 }, gui: ["j", "ArrowDown"], tui: "j,down", title: "Next row", hint: "j/k", label: "move" },
  { event: { type: "MOVE", by: -1 }, gui: ["k", "ArrowUp"], tui: "k,up", title: "Previous row" },
  { event: { type: "FIRST" }, gui: ["g", "Home"], tui: "g,home", title: "First row" },
  { event: { type: "LAST" }, gui: ["G", "End"], tui: "shift+g,end", title: "Last row" },
]

const NORMAL_KEYS: readonly Binding[] = [
  ...MOVES,
  {
    event: { type: "NEXT_SECTION" },
    gui: ["l", "ArrowRight", "Tab"],
    tui: "l,right,tab",
    title: "Next section",
    hint: "h/l",
    label: "section",
  },
  { event: { type: "PREV_SECTION" }, gui: ["h", "ArrowLeft"], tui: "h,left", title: "Previous section" },
  ...SECTIONS.map(
    (section, position): Binding => ({
      event: { type: "SHOW", section },
      gui: [String(position + 1)],
      tui: String(position + 1),
      title: `Show ${TITLES[section]}`,
    }),
  ),
  { event: { type: "OPEN" }, gui: ["Enter"], tui: "return", title: "Show details", hint: "⏎", label: "details" },
  { event: { type: "COPY" }, gui: ["y"], tui: "y", title: "Copy the change id, step, fix, operation or feature's revset", hint: "y", label: "copy" },
  { event: { type: "REFRESH" }, gui: ["r"], tui: "r", title: "Read the repository again", hint: "r", label: "refresh" },
  {
    event: { type: "FULLSCREEN" },
    gui: [],
    tui: "f",
    title: "Toggle full screen",
    hint: "f",
    label: "full screen",
    surfaces: ["panel"],
  },
  {
    event: { type: "CLOSE" },
    gui: [],
    tui: "escape,q",
    title: "Close the jj graph view",
    hint: "esc",
    label: "close",
    surfaces: ["panel", "screen"],
  },
  // The desktop app's graph operations, on the selected change.
  { event: { type: "PALETTE" }, gui: [" "], tui: "", title: "Every operation on the selected change", hint: "space", label: "actions", surfaces: GUI, optional: true },
  ...ACTIONS.flatMap((action): Binding[] =>
    action.key === undefined
      ? []
      : [
          {
            event: { type: "ACT", action: action.id },
            gui: [action.key],
            tui: "",
            title: action.title,
            ...(HINTED.has(action.id) ? { hint: typed(action.key), label: action.label } : {}),
            surfaces: GUI,
            optional: true,
          },
        ],
  ),
  { event: { type: "WC" }, gui: ["@"], tui: "", title: "Select the working copy", surfaces: GUI },
  // The dry-run plan.
  { event: { type: "PLAN", action: "undo" }, gui: ["u"], tui: "", title: "Undo the plan's last step", hint: "u", label: "undo", surfaces: GUI, optional: true },
  { event: { type: "PLAN", action: "redo" }, gui: ["U"], tui: "", title: "Redo the step undone last", hint: "shift+u", label: "redo", surfaces: GUI, optional: true },
  { event: { type: "PLAN", action: "apply" }, gui: ["A"], tui: "", title: "Apply the plan to the repository", hint: "shift+a", label: "apply", surfaces: GUI, optional: true },
  { event: { type: "PLAN", action: "discard" }, gui: ["X"], tui: "", title: "Discard the plan", hint: "shift+x", label: "discard", surfaces: GUI, optional: true },
  // The operation log.
  { event: { type: "TRAVEL", by: -1 }, gui: ["["], tui: "", title: "Look at the graph an operation ago", hint: "[", label: "history", surfaces: GUI, optional: true },
  { event: { type: "LOOK" }, gui: ["o"], tui: "", title: "Look at the graph as this operation left it", hint: "o", label: "look", surfaces: GUI, optional: true },
  { event: { type: "RESTORE" }, gui: ["R"], tui: "", title: "Preview restoring the repository to this operation", hint: "shift+r", label: "restore", surfaces: GUI, optional: true },
  { event: { type: "PROMPT", kind: "command" }, gui: [":"], tui: "", title: "Dry-run any jj command", hint: ":", label: "jj", surfaces: GUI },
  { event: { type: "PROMPT", kind: "revset" }, gui: ["/"], tui: "", title: "Draw another revset", hint: "/", label: "revset", surfaces: GUI },
]

const DETAIL_KEYS: readonly Binding[] = [
  { event: { type: "SCROLL", by: 1 }, gui: ["j", "ArrowDown"], tui: "j,down", title: "Scroll down", hint: "j/k", label: "scroll" },
  { event: { type: "SCROLL", by: -1 }, gui: ["k", "ArrowUp"], tui: "k,up", title: "Scroll up" },
  { event: { type: "COPY" }, gui: ["y"], tui: "y", title: "Copy the change id, step, fix, operation or feature's revset", hint: "y", label: "copy" },
  { event: { type: "BACK" }, gui: ["Escape", "Enter", "q"], tui: "escape,return,q", title: "Back to the list", hint: "esc", label: "back" },
]

const PICK_KEYS: readonly Binding[] = [
  { event: { type: "MOVE", by: 1 }, gui: ["j", "ArrowDown"], tui: "", title: "Next destination", hint: "j/k", label: "destination", surfaces: GUI },
  { event: { type: "MOVE", by: -1 }, gui: ["k", "ArrowUp"], tui: "", title: "Previous destination", surfaces: GUI },
  { event: { type: "FIRST" }, gui: ["g", "Home"], tui: "", title: "First destination", surfaces: GUI },
  { event: { type: "LAST" }, gui: ["G", "End"], tui: "", title: "Last destination", surfaces: GUI },
  { event: { type: "CHOOSE" }, gui: ["Enter"], tui: "", title: "Choose this destination", hint: "⏎", label: "choose", surfaces: GUI },
  { event: { type: "BACK" }, gui: ["Escape", "q"], tui: "", title: "Cancel", hint: "esc", label: "cancel", surfaces: GUI },
]

const PAST_KEYS: readonly Binding[] = [
  ...MOVES.map((binding) => ({ ...binding, surfaces: GUI })),
  { event: { type: "TRAVEL", by: -1 }, gui: ["["], tui: "", title: "An operation earlier", hint: "[/]", label: "older/newer", surfaces: GUI },
  { event: { type: "TRAVEL", by: 1 }, gui: ["]"], tui: "", title: "An operation later", surfaces: GUI },
  { event: { type: "RESTORE" }, gui: ["R"], tui: "", title: "Preview restoring the repository to this operation", hint: "shift+r", label: "restore here", surfaces: GUI },
  { event: { type: "PALETTE" }, gui: [" "], tui: "", title: "What can be read of the selected change", hint: "space", label: "actions", surfaces: GUI, optional: true },
  { event: { type: "ACT", action: "diff" }, gui: ["v"], tui: "", title: "Show the diff", hint: "v", label: "diff", surfaces: GUI, optional: true },
  { event: { type: "ACT", action: "evolog" }, gui: ["E"], tui: "", title: "Show its evolution", surfaces: GUI, optional: true },
  { event: { type: "COPY" }, gui: ["y"], tui: "", title: "Copy the change id", hint: "y", label: "copy", surfaces: GUI },
  { event: { type: "NOW" }, gui: ["Escape"], tui: "", title: "Back to now", hint: "esc", label: "now", surfaces: GUI },
]

const clamp = (value: number, length: number) => Math.min(Math.max(value, 0), Math.max(length - 1, 0))

/** The selected row's position in a section: its key's position, or the first row. */
export function cursorIndex(context: ViewContext, section: SectionID = context.section) {
  const index = context.cursor[section] === undefined ? -1 : context.rows[section].indexOf(context.cursor[section])
  return index < 0 ? 0 : index
}

/** The selected row's key in the current section, if the section has rows. */
export function selectedKey(context: ViewContext): string | undefined {
  return context.rows[context.section][cursorIndex(context)]
}

/** The cursor moved to a position in the current section. */
function moveTo(context: ViewContext, index: number) {
  const keys = context.rows[context.section]
  const key = keys[clamp(index, keys.length)]
  return key === undefined ? context.cursor : { ...context.cursor, [context.section]: key }
}

/**
 * Cursors for new rows: a row still there stays selected; a row that went away
 * hands the selection to whatever took its place; the graph starts on the
 * working copy.
 */
export function follow(context: ViewContext, rows: Rows, wc: string | null) {
  const cursor: Partial<Record<SectionID, string>> = {}
  for (const section of SECTIONS) {
    const keys = rows[section]
    const was = context.cursor[section]
    if (was !== undefined && keys.includes(was)) cursor[section] = was
    else if (was !== undefined && keys.length > 0) cursor[section] = keys[clamp(cursorIndex(context, section), keys.length)]
    else if (section === "graph" && wc !== null && keys.includes(wc)) cursor[section] = wc
  }
  return cursor
}

/** Everything a ROWS event replaces. */
function rowsPatch(context: ViewContext, event: RowsEvent) {
  return {
    rows: event.rows,
    cursor: follow(context, event.rows, event.wc),
    wc: event.wc,
    allowed: event.allowed ?? {},
    mutable: event.mutable ?? [],
    plan: event.plan ?? NO_PLAN,
  }
}

const next = (section: SectionID, offset: number) =>
  SECTIONS[(SECTIONS.indexOf(section) + offset + SECTIONS.length) % SECTIONS.length]

/** Whether the selected graph row allows an operation. */
export function allows(context: ViewContext, action: ActionID) {
  if (context.section !== "graph") return false
  const key = selectedKey(context)
  return key !== undefined && (context.allowed[key]?.includes(action) ?? false)
}

/** Where a pick may land: any other drawn change, and for a squash one that can still be rewritten. */
export function targetable(context: ViewContext, pick: Pick, key: string) {
  if (key === pick.source || !context.rows.graph.includes(key)) return false
  return pick.action !== "squash-into" || context.mutable.includes(key)
}

/** The next destination from the current one (or the change itself) in a direction, skipping what cannot be one. */
function nextTarget(context: ViewContext, pick: Pick, by: number) {
  const keys = context.rows.graph
  const step = by > 0 ? 1 : -1
  for (let at = keys.indexOf(pick.target ?? pick.source) + step; at >= 0 && at < keys.length; at += step)
    if (targetable(context, pick, keys[at])) return keys[at]
  return pick.target
}

/** The end destination in a direction. */
function endTarget(context: ViewContext, pick: Pick, last: boolean) {
  const keys = last ? [...context.rows.graph].reverse() : context.rows.graph
  return keys.find((key) => targetable(context, pick, key)) ?? pick.target
}

/**
 * The operations HISTORY can show, newest first. Without a dry run the newest
 * operation is the graph now, so it is not history; with one, it is the
 * repository now, without the plan.
 */
export function stops(context: ViewContext) {
  return context.plan.steps > 0 ? context.rows.ops : context.rows.ops.slice(1)
}

/** Whether the plan can take a step action now. */
export function planAllows(plan: PlanFacts, action: PlanAction) {
  switch (action) {
    case "undo":
      return plan.steps > 0
    case "redo":
      return plan.redo > 0
    case "apply":
      return plan.steps > 0 && !plan.stale
    case "discard":
      return plan.steps > 0 || plan.redo > 0
  }
}

export const viewMachine = setup({
  schemas: {
    context: types<ViewContext>(),
    input: types<{ surface: Surface; section?: SectionID }>(),
    /** A mode state's name and keys. */
    meta: types<ModeMeta>(),
    events: {
      /** The panel got or lost the keyboard. */
      FOCUS: types<{}>(),
      BLUR: types<{}>(),
      /** The rows changed: each section's row keys, the working copy's, and what the graph allows. */
      ROWS: types<Omit<RowsEvent, "type">>(),
      MOVE: types<{ by: number }>(),
      FIRST: types<{}>(),
      LAST: types<{}>(),
      /** A row was clicked: select it, open it when it is already selected, or in PICK choose it. */
      PICK: types<{ key: string }>(),
      NEXT_SECTION: types<{}>(),
      PREV_SECTION: types<{}>(),
      SHOW: types<{ section: SectionID }>(),
      OPEN: types<{}>(),
      BACK: types<{}>(),
      SCROLL: types<{ by: number }>(),
      COPY: types<{}>(),
      REFRESH: types<{}>(),
      FULLSCREEN: types<{}>(),
      CLOSE: types<{}>(),
      /** Run an operation on the selected change, or ask for its second change first. */
      ACT: types<{ action: ActionID; name?: string }>(),
      /** Offer every operation on the selected change. */
      PALETTE: types<{}>(),
      /** Step, apply or discard the dry-run plan. */
      PLAN: types<{ action: PlanAction }>(),
      /** Ask for a jj command to dry-run, or a revset to draw. */
      PROMPT: types<{ kind: PromptKind }>(),
      /** Select a row without opening it, as after an operation made it. */
      SELECT: types<{ key: string }>(),
      /** Select the working copy. */
      WC: types<{}>(),
      /** PICK: the pointer is over a row, as when dragging a change. */
      HOVER: types<{ key: string }>(),
      /** PICK: take the destination. */
      CHOOSE: types<{}>(),
      /** Look at the graph an operation earlier (-1) or later (+1). */
      TRAVEL: types<{ by: number }>(),
      /** Ops: look at the graph as the selected operation left it. */
      LOOK: types<{}>(),
      /** HISTORY: back to now. */
      NOW: types<{}>(),
      /** Preview restoring the repository to the operation looked at or selected. */
      RESTORE: types<{}>(),
    },
    emitted: {
      /** Copy the selected row's text. */
      copy: types<{ section: SectionID; key: string }>(),
      /** Scroll the open detail. */
      scroll: types<{ by: number }>(),
      refresh: types<{}>(),
      fullscreen: types<{}>(),
      close: types<{}>(),
      /** Run an operation on a change, with its destination when it needed one; `at` is the operation looked at. */
      act: types<{ action: ActionID; key: string; target?: string; name?: string; at: string | null }>(),
      /** Offer every operation on a change. */
      palette: types<{ key: string; at: string | null }>(),
      plan: types<{ action: PlanAction }>(),
      prompt: types<{ kind: PromptKind }>(),
      /** Preview restoring the repository to an operation. */
      restore: types<{ op: string }>(),
    },
  },
}).createMachine({
  id: "graphView",
  description: "The jj graph panel: keyboard focus, mode, section and selection, and in the desktop app what the graph runs.",
  context: ({ input }) => ({
    surface: input.surface,
    section: input.section ?? "graph",
    rows: NO_ROWS,
    cursor: {},
    wc: null,
    allowed: {},
    mutable: [],
    plan: NO_PLAN,
    pick: null,
    viewing: null,
  }),
  type: "parallel",
  states: {
    focus: {
      description: "Keys reach the panel only while it has focus; until then the prompt has them.",
      initial: "prompt",
      states: {
        prompt: { on: { FOCUS: { target: "focused" } } },
        focused: { on: { BLUR: { target: "prompt" } } },
      },
    },
    mode: {
      initial: "normal",
      on: {
        // Showing a section always starts in its list, and in the present.
        NEXT_SECTION: ({ context }) => ({ target: ".normal", context: { section: next(context.section, 1) } }),
        PREV_SECTION: ({ context }) => ({ target: ".normal", context: { section: next(context.section, -1) } }),
        SHOW: ({ event }) => ({ target: ".normal", context: { section: event.section } }),
        ROWS: ({ context, event }) => ({ context: rowsPatch(context, event) }),
        // Conditions and targets stay single expressions with literal targets,
        // so Stately's source import projects every branch onto the graph.
        COPY: ({ context }, enq) => {
          if (selectedKey(context) === undefined) return
          enq.emit({ type: "copy", section: context.section, key: selectedKey(context) ?? "" })
          return {}
        },
      },
      states: {
        normal: {
          description: "Moving through a section's rows; in the desktop app, acting on the selected change.",
          meta: { mode: "NORMAL", keys: NORMAL_KEYS } satisfies ModeMeta,
          on: {
            MOVE: ({ context, event }) => ({ context: { cursor: moveTo(context, cursorIndex(context) + event.by) } }),
            FIRST: ({ context }) => ({ context: { cursor: moveTo(context, 0) } }),
            LAST: ({ context }) => ({ context: { cursor: moveTo(context, context.rows[context.section].length - 1) } }),
            PICK: ({ context, event }) => {
              if (!context.rows[context.section].includes(event.key)) return
              if (selectedKey(context) === event.key) return { target: "detail" }
              return { context: { cursor: { ...context.cursor, [context.section]: event.key } } }
            },
            SELECT: ({ context, event }) => {
              if (!context.rows[context.section].includes(event.key)) return
              return { context: { cursor: { ...context.cursor, [context.section]: event.key } } }
            },
            WC: ({ context }) => {
              if (context.wc === null || !context.rows.graph.includes(context.wc)) return
              return { context: { section: "graph", cursor: { ...context.cursor, graph: context.wc } } }
            },
            OPEN: ({ context }) => {
              if (selectedKey(context) === undefined) return
              return { target: "detail" }
            },
            REFRESH: (_, enq) => {
              enq.emit({ type: "refresh" })
              return {}
            },
            FULLSCREEN: ({ context }, enq) => {
              if (context.surface !== "panel") return
              enq.emit({ type: "fullscreen" })
              return {}
            },
            CLOSE: ({ context }, enq) => {
              if (context.surface === "gui") return
              enq.emit({ type: "close" })
              return {}
            },
            ACT: ({ context, event }, enq) => {
              if (!allows(context, event.action)) return
              const key = selectedKey(context) ?? ""
              if (ACTIONS.find((candidate) => candidate.id === event.action)?.pick)
                return {
                  target: "pick",
                  context: { pick: { action: event.action, source: key, target: null, ...(event.name ? { name: event.name } : {}) } },
                }
              enq.emit({ type: "act", action: event.action, key, at: null })
              return {}
            },
            PALETTE: ({ context }, enq) => {
              const key = selectedKey(context)
              if (context.section !== "graph" || key === undefined || context.surface !== "gui") return
              enq.emit({ type: "palette", key, at: null })
              return {}
            },
            PLAN: ({ context, event }, enq) => {
              if (context.surface !== "gui" || !planAllows(context.plan, event.action)) return
              enq.emit({ type: "plan", action: event.action })
              return {}
            },
            PROMPT: ({ context, event }, enq) => {
              if (context.surface !== "gui") return
              enq.emit({ type: "prompt", kind: event.kind })
              return {}
            },
            TRAVEL: ({ context, event }) => {
              const past = stops(context)
              if (context.surface !== "gui" || event.by >= 0 || past.length === 0) return
              return { target: "past", context: { section: "graph", viewing: past[0] } }
            },
            LOOK: ({ context }) => {
              const op = selectedKey(context)
              if (context.surface !== "gui" || context.section !== "ops" || op === undefined || !stops(context).includes(op))
                return
              return { target: "past", context: { section: "graph", viewing: op } }
            },
            RESTORE: ({ context }, enq) => {
              const op = selectedKey(context)
              if (context.surface !== "gui" || context.section !== "ops" || op === undefined || op === context.rows.ops[0])
                return
              enq.emit({ type: "restore", op })
              return {}
            },
          },
        },
        detail: {
          description: "Reading the selected row.",
          meta: { mode: "DETAIL", keys: DETAIL_KEYS } satisfies ModeMeta,
          on: {
            BACK: { target: "normal" },
            SCROLL: ({ event }, enq) => {
              enq.emit({ type: "scroll", by: event.by })
              return {}
            },
            // The detail shows the row it was opened on; when that row goes away, back to the list.
            ROWS: ({ context, event }) =>
              event.rows[context.section].includes(selectedKey(context) ?? "")
                ? { context: rowsPatch(context, event) }
                : { target: "normal", context: rowsPatch(context, event) },
          },
        },
        pick: {
          description: "Choosing where an operation goes: the change it moves stays selected, the destination moves.",
          meta: { mode: "PICK", keys: PICK_KEYS } satisfies ModeMeta,
          on: {
            MOVE: ({ context, event }) => {
              if (!context.pick) return
              return { context: { pick: { ...context.pick, target: nextTarget(context, context.pick, event.by) } } }
            },
            FIRST: ({ context }) => {
              if (!context.pick) return
              return { context: { pick: { ...context.pick, target: endTarget(context, context.pick, false) } } }
            },
            LAST: ({ context }) => {
              if (!context.pick) return
              return { context: { pick: { ...context.pick, target: endTarget(context, context.pick, true) } } }
            },
            HOVER: ({ context, event }) => {
              if (!context.pick || !targetable(context, context.pick, event.key)) return
              return { context: { pick: { ...context.pick, target: event.key } } }
            },
            CHOOSE: ({ context }, enq) => {
              const pick = context.pick
              if (!pick || pick.target === null) return
              enq.emit({ type: "act", action: pick.action, key: pick.source, target: pick.target, at: null, ...(pick.name ? { name: pick.name } : {}) })
              return { target: "normal", context: { pick: null } }
            },
            PICK: ({ context, event }, enq) => {
              const pick = context.pick
              if (!pick || !targetable(context, pick, event.key)) return
              enq.emit({ type: "act", action: pick.action, key: pick.source, target: event.key, at: null, ...(pick.name ? { name: pick.name } : {}) })
              return { target: "normal", context: { pick: null } }
            },
            BACK: { target: "normal", context: { pick: null } },
            // The change being moved went away: nothing to move. A destination that went away is forgotten.
            ROWS: ({ context, event }) => {
              const patch = rowsPatch(context, event)
              const pick = context.pick
              if (!pick || !event.rows.graph.includes(pick.source)) return { target: "normal", context: { ...patch, pick: null } }
              const target = pick.target !== null && targetable({ ...context, ...patch }, pick, pick.target) ? pick.target : null
              return { context: { ...patch, pick: { ...pick, target } } }
            },
          },
        },
        past: {
          description: "Looking at the graph as an earlier operation left it: it can be read, and the repository restored to it.",
          meta: { mode: "HISTORY", keys: PAST_KEYS } satisfies ModeMeta,
          on: {
            MOVE: ({ context, event }) => ({ context: { cursor: moveTo(context, cursorIndex(context) + event.by) } }),
            FIRST: ({ context }) => ({ context: { cursor: moveTo(context, 0) } }),
            LAST: ({ context }) => ({ context: { cursor: moveTo(context, context.rows[context.section].length - 1) } }),
            PICK: ({ context, event }) => {
              if (!context.rows.graph.includes(event.key)) return
              return { context: { cursor: { ...context.cursor, graph: event.key } } }
            },
            SELECT: ({ context, event }) => {
              if (!context.rows.graph.includes(event.key)) return
              return { context: { cursor: { ...context.cursor, graph: event.key } } }
            },
            TRAVEL: ({ context, event }) => {
              const past = stops(context)
              const at = past.indexOf(context.viewing ?? "") - Math.sign(event.by)
              // Later than the newest stop is now.
              if (at < 0) return { target: "normal", context: { viewing: null } }
              if (at >= past.length) return
              return { context: { viewing: past[at] } }
            },
            NOW: { target: "normal", context: { viewing: null } },
            RESTORE: ({ context }, enq) => {
              if (context.viewing === null) return
              enq.emit({ type: "restore", op: context.viewing })
              return { target: "normal", context: { viewing: null } }
            },
            ACT: ({ context, event }, enq) => {
              if (!allows(context, event.action)) return
              enq.emit({ type: "act", action: event.action, key: selectedKey(context) ?? "", at: context.viewing })
              return {}
            },
            PALETTE: ({ context }, enq) => {
              const key = selectedKey(context)
              if (key === undefined) return
              enq.emit({ type: "palette", key, at: context.viewing })
              return {}
            },
          },
        },
      },
    },
  },
})

/** One line of the hint bar: a key, what it does, and whether the machine would take it now. */
export interface Hint {
  readonly hint: string
  readonly label: string
  readonly enabled: boolean
  readonly binding: Binding
}

interface ViewSnapshot {
  readonly context: ViewContext
  matches(value: unknown): boolean
  can(event: ViewEvent): boolean
  getMeta(): Record<string, unknown>
}

const MODES = ["detail", "pick", "past", "normal"] as const

/** The active mode state's declaration. */
export function modeMeta(snapshot: ViewSnapshot): ModeMeta {
  const meta = snapshot.getMeta()
  for (const mode of MODES) {
    const declared = meta[`graphView.mode.${mode}`]
    if (declared) return declared as ModeMeta
  }
  return meta["graphView.mode.normal"] as ModeMeta
}

/** The mode line's label: PROMPT while the panel does not have the keyboard, else the mode's name. */
export function badge(snapshot: ViewSnapshot): "PROMPT" | ModeMeta["mode"] {
  return snapshot.matches({ focus: "prompt" }) ? "PROMPT" : modeMeta(snapshot).mode
}

/** The keys of the current mode on this surface, in the order they are declared. */
export function bindings(snapshot: ViewSnapshot): Binding[] {
  const surface = snapshot.context.surface
  return modeMeta(snapshot).keys.filter((binding) => binding.surfaces === undefined || binding.surfaces.includes(surface))
}

/**
 * The hint line: one entry per key that declares a hint, enabled when the
 * machine would take its event. An optional key the machine would refuse is
 * left out, so the line names what the selected change allows.
 */
export function hints(snapshot: ViewSnapshot): Hint[] {
  return bindings(snapshot).flatMap((binding) => {
    if (binding.hint === undefined) return []
    const enabled = snapshot.can(binding.event)
    if (binding.optional && !enabled) return []
    return [{ hint: binding.hint, label: binding.label ?? binding.title, enabled, binding }]
  })
}
