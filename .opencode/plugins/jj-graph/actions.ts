// The jj operations the desktop graph offers on a change: the command each one
// adds to the dry-run plan, when it applies, and the choices a move leaves.
// Nothing here touches the repository: every operation is one jj command the
// plan runs (rpc.ts `run`), and the plan is applied only when the person says
// so. Commands name changes by their full ids, which survive the plan being
// replayed, as the web UI's drags do. Pure, and tested by actions.test.ts.
import { short, title, type Node } from "./model"

export type ActionID =
  | "new"
  | "insert-after"
  | "insert-before"
  | "merge"
  | "duplicate"
  | "edit"
  | "describe"
  | "squash"
  | "squash-into"
  | "split"
  | "restore"
  | "abandon"
  | "move"
  | "bookmark"
  | "bookmark-move"
  | "diff"
  | "evolog"

export type Group = "Create" | "Rewrite" | "Move" | "Bookmarks" | "Inspect"

export interface Action {
  readonly id: ActionID
  readonly title: string
  /** A short name for the hint line. */
  readonly label: string
  readonly group: Group
  /** The key that runs it in the desktop panel (`KeyboardEvent.key`). */
  readonly key?: string
  /** It needs a second change: the panel asks for one (PICK). */
  readonly pick?: true
  /** It only reads, so it works while looking back at an earlier operation. */
  readonly read?: true
  /** It throws work away; the menu says so. */
  readonly danger?: true
}

export const ACTIONS: readonly Action[] = [
  { id: "new", title: "New change on top", label: "new", group: "Create", key: "n" },
  { id: "insert-after", title: "Insert a new change after", label: "insert after", group: "Create", key: "i" },
  { id: "insert-before", title: "Insert a new change before", label: "insert before", group: "Create", key: "I" },
  { id: "merge", title: "New merge with…", label: "merge", group: "Create", key: "N", pick: true },
  { id: "duplicate", title: "Duplicate", label: "duplicate", group: "Create", key: "c" },
  { id: "edit", title: "Edit: make it the working copy", label: "edit", group: "Rewrite", key: "e" },
  { id: "describe", title: "Describe…", label: "describe", group: "Rewrite", key: "d" },
  { id: "squash", title: "Squash into its parent", label: "squash", group: "Rewrite", key: "s" },
  { id: "squash-into", title: "Squash into…", label: "squash into", group: "Rewrite", key: "S", pick: true },
  { id: "split", title: "Split by files…", label: "split", group: "Rewrite", key: "p" },
  { id: "restore", title: "Discard its changes", label: "discard changes", group: "Rewrite", danger: true },
  { id: "abandon", title: "Abandon", label: "abandon", group: "Rewrite", key: "a", danger: true },
  { id: "move", title: "Move…", label: "rebase", group: "Move", key: "m", pick: true },
  { id: "bookmark", title: "Set a bookmark here…", label: "bookmark", group: "Bookmarks", key: "b" },
  { id: "bookmark-move", title: "Move a bookmark…", label: "move bookmark", group: "Bookmarks", pick: true },
  { id: "diff", title: "Show the diff", label: "diff", group: "Inspect", key: "v", read: true },
  { id: "evolog", title: "Show its evolution", label: "evolution", group: "Inspect", key: "E", read: true },
]

const BY_ID = new Map(ACTIONS.map((action) => [action.id, action]))
export const action = (id: ActionID): Action => BY_ID.get(id)!

/** How a command names a change: its change id, unless that is ambiguous (divergent) or gone (hidden). */
export const rev = (node: Node) => (node.divergent || node.hidden ? node.id : node.change)

/** What the graph around a change says about what can be done to it. */
export interface Situation {
  /** Looking back at an earlier operation: the past can be read, not changed. */
  readonly past: boolean
  /** The drawn revisions, by commit id. */
  readonly byId: ReadonlyMap<string, Node>
}

export function situation(nodes: readonly Node[], past = false): Situation {
  return { past, byId: new Map(nodes.map((node) => [node.id, node])) }
}

/** Whether an action applies to a change. jj and the jjr guardrails still have the last word. */
export function available(id: ActionID, node: Node, at: Situation): boolean {
  if (action(id).read) return true
  if (at.past) return false
  const mutable = !node.immutable
  switch (id) {
    // Anything can be built on, copied, or bookmarked.
    case "new":
    case "insert-after":
    case "merge":
    case "duplicate":
    case "bookmark":
      return true
    case "bookmark-move":
      return node.bookmarks.length > 0
    case "edit":
      return mutable && !node.wc
    case "squash": {
      // One parent to fold into, and not one known to be immutable.
      if (!mutable || node.parents.length !== 1) return false
      return at.byId.get(node.parents[0])?.immutable !== true
    }
    case "split":
      return mutable && node.paths.length >= 2
    case "restore":
      return mutable && !node.empty
    default:
      return mutable
  }
}

/** Every action that applies to a change, in menu order. */
export const availableFor = (node: Node, at: Situation): ActionID[] =>
  ACTIONS.filter((candidate) => available(candidate.id, node, at)).map((candidate) => candidate.id)

/** The command an action adds to the plan, for the actions that need nothing more than the change. */
export function command(id: ActionID, node: Node): string[] | undefined {
  const x = rev(node)
  switch (id) {
    case "new":
      return ["new", x]
    case "insert-after":
      return ["new", "-A", x]
    case "insert-before":
      return ["new", "-B", x]
    case "duplicate":
      return ["duplicate", x]
    case "edit":
      return ["edit", x]
    case "squash":
      return ["squash", "-r", x]
    case "restore":
      return ["restore", "--changes-in", x]
    case "abandon":
      return ["abandon", x]
    default:
      return undefined
  }
}

export const describe = (node: Node, message: string) => ["describe", rev(node), "-m", message]
export const setBookmark = (name: string, node: Node) => ["bookmark", "set", name, "-r", rev(node), "--allow-backwards"]
export const renameBookmark = (from: string, to: string) => ["bookmark", "rename", from, to]
export const deleteBookmark = (name: string) => ["bookmark", "delete", name]
/** The selected files go to the first change, under the message; the rest stay in the second. */
export const split = (node: Node, message: string, paths: readonly string[]) => [
  "split",
  "-r",
  rev(node),
  "-m",
  message,
  ...paths.map((path) => `root-file:${JSON.stringify(path)}`),
]
export const restoreVersion = (commit: string, node: Node) => ["restore", "--from", commit, "--into", rev(node)]
export const restoreOperation = (op: string) => ["op", "restore", op]
export const revertOperation = (op: string) => ["op", "revert", op]

/** One way to finish a move, a drop or another two-change action. */
export interface Choice {
  readonly title: string
  readonly detail?: string
  readonly args: readonly string[]
}

const name = (node: Node) => `“${title(node.description) === "(no description)" ? short(node.change) : title(node.description)}”`

function parentRevs(node: Node, byId: ReadonlyMap<string, Node>) {
  return node.parents.map((parent) => {
    const drawn = byId.get(parent)
    return drawn ? rev(drawn) : parent
  })
}

/** What moving `x` onto `y` can mean, most common first; empty when nothing can. */
export function moveChoices(x: Node, y: Node, at: Situation): Choice[] {
  if (x.id === y.id || at.past) return []
  const X = rev(x)
  const Y = rev(y)
  const choices: Choice[] = []
  if (!x.immutable) {
    choices.push({ title: "Move here with its descendants", detail: "Rebase it and everything on top of it.", args: ["rebase", "-s", X, "-o", Y] })
    choices.push({ title: "Move only this change here", detail: "Its children stay, reattached to its parents.", args: ["rebase", "-r", X, "-o", Y] })
    choices.push({ title: "Move its whole branch here", detail: "Everything since it left the destination's ancestry.", args: ["rebase", "-b", X, "-o", Y] })
    choices.push({ title: "Insert it right after", detail: `Between ${name(y)} and its children.`, args: ["rebase", "-r", X, "-A", Y] })
    if (!y.immutable) {
      choices.push({ title: "Insert it right before", detail: `Between ${name(y)} and its parents.`, args: ["rebase", "-r", X, "-B", Y] })
      choices.push({ title: "Squash it into this change", detail: `Fold its content into ${name(y)}.`, args: ["squash", "--from", X, "--into", Y] })
    }
    if (!x.parents.includes(y.id)) {
      choices.push({
        title: "Add as an extra parent",
        detail: "Turn it into a merge.",
        args: ["rebase", "-s", X, ...parentRevs(x, at.byId).flatMap((parent) => ["-o", parent]), "-o", Y],
      })
    }
  }
  choices.push({ title: "Duplicate it onto this change", detail: "The original stays where it is.", args: ["duplicate", X, "-o", Y] })
  return choices
}

/** The one command a picked target means for an action other than a move. */
export function pickCommand(id: ActionID, x: Node, y: Node, bookmark?: string): string[] | undefined {
  if (x.id === y.id) return undefined
  switch (id) {
    case "merge":
      return ["new", rev(x), rev(y)]
    case "squash-into":
      return y.immutable ? undefined : ["squash", "--from", rev(x), "--into", rev(y)]
    case "bookmark-move":
      return bookmark ? setBookmark(bookmark, y) : undefined
    default:
      return undefined
  }
}

/** Taking one parent away from a merge: it stays on the rest. */
export function removeParent(node: Node, parent: string, at: Situation): string[] | undefined {
  if (node.immutable || node.parents.length < 2 || !node.parents.includes(parent)) return undefined
  const rest = parentRevs({ ...node, parents: node.parents.filter((id) => id !== parent) }, at.byId)
  return ["rebase", "-s", rev(node), ...rest.flatMap((id) => ["-o", id])]
}

/** A command as the plan lists it: full ids shortened, anything unusual quoted. */
export function display(args: readonly string[]) {
  return `jj ${args
    .map((arg) => {
      if (/^[k-z]{32}$/.test(arg) || /^[0-9a-f]{40}$/.test(arg)) return arg.slice(0, 8)
      return /^[\w@./:=+-]+$/.test(arg) ? arg : JSON.stringify(arg)
    })
    .join(" ")}`
}

/** A key as a menu shows it: a capital letter is typed with Shift. */
export const keyLabel = (key: string) => (/^[A-Z]$/.test(key) ? `⇧${key}` : key)

/** What the action menu does with an entry. */
export type Intent =
  /** Run the action as its key would. */
  | { readonly kind: "act"; readonly action: ActionID; readonly name?: string }
  /** Add this command to the plan. */
  | { readonly kind: "run"; readonly args: readonly string[] }
  /** Ask for a bookmark's new name. */
  | { readonly kind: "rename"; readonly name: string }
  /** Copy text. */
  | { readonly kind: "copy"; readonly text: string }

export interface Entry {
  readonly title: string
  readonly group: Group
  /** The key, and the command when the entry runs one. */
  readonly detail?: string
  readonly intent: Intent
}

/** The action menu for a change: everything that applies to it, grouped as the menu lists them. */
export function menu(node: Node, at: Situation): Entry[] {
  const entries: Entry[] = []
  for (const candidate of ACTIONS) {
    if (candidate.id === "bookmark-move" || !available(candidate.id, node, at)) continue
    const args = command(candidate.id, node)
    const detail = [candidate.key && keyLabel(candidate.key), args && display(args)].filter(Boolean).join("  ·  ")
    entries.push({ title: candidate.title, group: candidate.group, detail: detail || undefined, intent: { kind: "act", action: candidate.id } })
  }
  if (!at.past) {
    for (const bookmark of node.bookmarks) {
      entries.push({ title: `Move bookmark ${bookmark.name}…`, group: "Bookmarks", intent: { kind: "act", action: "bookmark-move", name: bookmark.name } })
      entries.push({ title: `Rename bookmark ${bookmark.name}…`, group: "Bookmarks", intent: { kind: "rename", name: bookmark.name } })
      const args = deleteBookmark(bookmark.name)
      entries.push({ title: `Delete bookmark ${bookmark.name}`, group: "Bookmarks", detail: display(args), intent: { kind: "run", args } })
    }
    for (const parent of node.parents) {
      const args = removeParent(node, parent, at)
      if (!args) continue
      const drawn = at.byId.get(parent)
      entries.push({
        title: `Stop merging ${drawn ? name(drawn) : short(parent)}`,
        group: "Move",
        detail: display(args),
        intent: { kind: "run", args },
      })
    }
  }
  entries.push({ title: "Copy the change id", group: "Inspect", detail: "y", intent: { kind: "copy", text: node.change } })
  entries.push({ title: "Copy the commit id", group: "Inspect", intent: { kind: "copy", text: node.id } })
  return entries
}
