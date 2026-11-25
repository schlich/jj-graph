// The CI view: the repository's work in progress read as features, and for
// each feature the jj objects that say how far it is from shipping. Pure, and
// tested by features.test.ts; ci.tsx draws it in the desktop app's jj graph
// panel, and the TUI lists it as rows.
//
// jj has no branches to be on, so a feature is read off the graph: a line of
// changes above immutable history that ends at a bookmark or at a head. A
// bookmark below a head is a layer of its own, as in a stack of topics, and so
// is a change two lines of work share. An empty, undescribed working copy on
// top of a feature belongs to it; one on immutable history is no feature yet.
//
// Each feature then names its objects: the base it stands on (and whether the
// trunk has moved past it), its changes, its bookmarks and where each remote
// has them, the workspaces checked out in it, its tags, the verify command's
// verdicts and jjr's diagnostics. The steps line them up as a pipeline:
// described, conflict-free, verified, bookmarked, pushed.
import * as M from "./model"

/** What the CI view reads: every change above immutable history, what each stands on, and the trunk. */
export const REVSET = "present(@) | ancestors(immutable_heads().., 2) | present(trunk())"

export type StepID = "described" | "clean" | "verified" | "bookmarked" | "pushed"
/** `unknown`: nothing says either way, as when the verify command has not run. */
export type StepState = "done" | "todo" | "failed" | "unknown"

export interface Step {
  readonly id: StepID
  readonly label: string
  readonly state: StepState
  /** Why it is in that state, as a sentence fragment. */
  readonly detail: string
}

/** How far a feature is: its first step that is not done, or `blocked` when a step failed. */
export type Stage = "blocked" | "draft" | "ready" | "bookmarked" | "pushed"

export interface FeatureChange {
  /** The graph row's key (`rowKey` in model.ts). */
  readonly key: string
  readonly node: M.Node
  /** The verify command's verdict, when it ran. */
  readonly verified?: string
  /** An empty, undescribed working copy on top of the feature. */
  readonly scratch: boolean
}

/** Where one remote has a bookmark. */
export interface RemoteState {
  readonly remote: string
  /** `name@remote`. */
  readonly ref: string
  /** The remote has the bookmark on the same commit. */
  readonly synced: boolean
  /** Otherwise: the drawn change the remote has it on. */
  readonly at?: { readonly key: string; readonly node: M.Node }
}

export interface FeatureBookmark {
  readonly name: string
  readonly conflict: boolean
  /** The change it is on. */
  readonly key: string
  /** It is on the feature's tip. */
  readonly tip: boolean
  /**
   * The remotes that have it on a drawn commit. None means it was never
   * pushed, or it moved since: the remote's commit is then no longer visible.
   */
  readonly remotes: readonly RemoteState[]
}

/** What a feature stands on. */
export interface FeatureBase {
  /** The commit id. */
  readonly id: string
  /** The commit, when the revset draws it. */
  readonly node?: M.Node
  /** The feature it is stacked on, when the commit is another feature's. */
  readonly feature?: string
  /** The bookmarks, remote bookmarks and tags on it. */
  readonly refs: readonly string[]
  /** Immutable history has moved past it: the feature is behind the trunk. */
  readonly behind: boolean
}

export interface Feature {
  /** The tip's row key: the feature's identity while its changes are rewritten. */
  readonly key: string
  /** The tip's bookmark, or the feature's title. */
  readonly name: string
  readonly title: string
  readonly tip: M.Node
  /** Newest first. */
  readonly changes: readonly FeatureChange[]
  readonly bases: readonly FeatureBase[]
  readonly bookmarks: readonly FeatureBookmark[]
  /** Remote bookmarks on its changes that no local bookmark answers to. */
  readonly remotes: readonly string[]
  /** The workspaces checked out in it; `@` is this one. */
  readonly workspaces: readonly string[]
  readonly tags: readonly string[]
  /** This workspace's working copy is one of its changes. */
  readonly wc: boolean
  readonly diagnostics: readonly M.Diagnostic[]
  readonly steps: readonly Step[]
  readonly stage: Stage
  readonly tone: M.Tone
  /** A revset for exactly its changes. */
  readonly revset: string
}

export interface CiView {
  readonly features: readonly Feature[]
  /** Empty, undescribed working copies on immutable history: where a feature would start. */
  readonly idle: readonly M.Node[]
}

export const STAGES: Readonly<Record<Stage, string>> = {
  blocked: "blocked",
  draft: "draft",
  ready: "ready",
  bookmarked: "bookmarked",
  pushed: "pushed",
}

const TONES: Readonly<Record<Stage, M.Tone>> = {
  blocked: "error",
  draft: "idle",
  ready: "idle",
  bookmarked: "busy",
  pushed: "ok",
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`
const described = (node: M.Node) => node.description.trim() !== ""
/** A change id short enough to read and long enough for jj to resolve. */
export const changeId = (node: Pick<M.Node, "change" | "prefix">) => node.change.slice(0, Math.max(8, node.prefix.length))
export const refs = (node: M.Node) => [...node.bookmarks.map((b) => b.name), ...node.remotes, ...node.tags.map((t) => `tag:${t}`)]

/** `name@remote`, split at its last `@`. */
function remoteRef(ref: string) {
  const at = ref.lastIndexOf("@")
  return at < 0 ? { name: ref, remote: "" } : { name: ref.slice(0, at), remote: ref.slice(at + 1) }
}

export function ciView(state: M.State): CiView {
  const nodes = M.order(state.nodes)
  const byId = new Map(nodes.map((node) => [node.id, node]))
  const work = nodes.filter((node) => !node.immutable && !node.hidden)
  const working = new Set(work.map((node) => node.id))
  const parentsOf = (node: M.Node) => node.parents.flatMap((id) => (byId.has(id) ? [byId.get(id)!] : []))

  const children = new Map<string, M.Node[]>()
  for (const node of work)
    for (const parent of parentsOf(node))
      if (working.has(parent.id)) children.set(parent.id, [...(children.get(parent.id) ?? []), node])
  const kids = (node: M.Node) => children.get(node.id) ?? []

  // A working copy nothing was done in yet: on a feature it is part of it, on immutable history it is idle.
  const blank = (node: M.Node) =>
    node.empty && !described(node) && node.bookmarks.length === 0 && kids(node).length === 0 && node.parents.length === 1
  const scratch = new Map<string, M.Node>()
  const idle: M.Node[] = []
  for (const node of work) {
    if (!blank(node)) continue
    const parent = byId.get(node.parents[0])
    if (parent && working.has(parent.id)) scratch.set(node.id, parent)
    else idle.push(node)
  }
  const idling = new Set(idle.map((node) => node.id))
  const real = work.filter((node) => !scratch.has(node.id) && !idling.has(node.id))
  const realKids = (node: M.Node) => kids(node).filter((kid) => !scratch.has(kid.id))

  // A feature ends at a bookmark, at a head, or where two lines of work part.
  const isTip = (node: M.Node) => node.bookmarks.length > 0 || realKids(node).length !== 1
  const owners = new Map<string, M.Node>()
  // `real` lists children before parents, so a change's only child already has its owner.
  for (const node of real) owners.set(node.id, isTip(node) ? node : (owners.get(realKids(node)[0].id) ?? node))
  for (const [id, parent] of scratch) owners.set(id, owners.get(parent.id) ?? parent)

  // Where every remote has every bookmark, among the drawn commits.
  const remoteAt = new Map<string, M.Node>()
  const locals = new Set<string>()
  for (const node of nodes) {
    for (const ref of node.remotes) remoteAt.set(ref, node)
    for (const bookmark of node.bookmarks) locals.add(bookmark.name)
  }
  // Immutable history that has a newer immutable commit on top of it.
  const passed = new Set<string>()
  for (const node of nodes) if (node.immutable) for (const edge of node.edges) if (edge.to !== null) passed.add(edge.to)

  const features = real.filter(isTip).map((tip): Feature => {
    const mine = work.filter((node) => owners.get(node.id) === tip)
    const own = new Set(mine.map((node) => node.id))
    const solid = mine.filter((node) => !scratch.has(node.id))
    const changes = mine.map((node): FeatureChange => {
      const verified = state.jjr.verification[node.change]
      return {
        key: M.rowKey(node),
        node,
        scratch: scratch.has(node.id),
        ...(verified && verified !== "unknown" ? { verified } : {}),
      }
    })

    const bases = new Map<string, FeatureBase>()
    for (const node of solid)
      for (const id of node.parents) {
        if (own.has(id) || bases.has(id)) continue
        const parent = byId.get(id)
        const owner = parent ? owners.get(parent.id) : undefined
        bases.set(id, {
          id,
          ...(parent ? { node: parent } : {}),
          ...(owner ? { feature: M.rowKey(owner) } : {}),
          refs: parent ? refs(parent) : [],
          behind: passed.has(id),
        })
      }

    const bookmarks = solid.flatMap((node) =>
      node.bookmarks.map((bookmark): FeatureBookmark => {
        const remotes = [...remoteAt]
          .filter(([ref]) => remoteRef(ref).name === bookmark.name)
          .map(([ref, at]): RemoteState => ({
            remote: remoteRef(ref).remote,
            ref,
            synced: at.id === node.id,
            ...(at.id === node.id ? {} : { at: { key: M.rowKey(at), node: at } }),
          }))
        return { name: bookmark.name, conflict: !!bookmark.conflict, key: M.rowKey(node), tip: node.id === tip.id, remotes }
      }),
    )
    const remotes = solid.flatMap((node) => node.remotes.filter((ref) => !locals.has(remoteRef(ref).name)))
    const wc = mine.some((node) => node.wc)
    const workspaces = [...new Set([...(wc ? ["@"] : []), ...mine.flatMap((node) => node.workspaces)])]
    const tags = solid.flatMap((node) => node.tags)
    const ids = new Set(solid.map((node) => node.change))
    const diagnostics = state.jjr.diagnostics.filter((d) =>
      (d.affectedChanges ?? []).some((change) => [...ids].some((id) => id.startsWith(change) || change.startsWith(id))),
    )

    const steps = stepsOf(solid, changes, bookmarks)
    const stage = stageOf(steps)
    const titled = solid.find(described) ?? tip
    return {
      key: M.rowKey(tip),
      name: tip.bookmarks[0]?.name ?? M.title(titled.description),
      title: M.title(titled.description),
      tip,
      changes,
      bases: [...bases.values()],
      bookmarks,
      remotes,
      workspaces,
      tags,
      wc,
      diagnostics,
      steps,
      stage,
      tone: TONES[stage],
      revset: solid.map(changeId).join(" | "),
    }
  })
  return { features, idle }
}

function stepsOf(solid: readonly M.Node[], changes: readonly FeatureChange[], bookmarks: readonly FeatureBookmark[]): Step[] {
  const untitled = solid.filter((node) => !described(node)).length
  const conflicts = solid.filter((node) => node.conflict).length
  const divergent = solid.filter((node) => node.divergent).length
  const torn = bookmarks.filter((bookmark) => bookmark.conflict)
  const wrong = [
    conflicts ? plural(conflicts, "conflicted change") : "",
    divergent ? plural(divergent, "divergent change") : "",
    torn.length ? `${torn.map((bookmark) => bookmark.name).join(", ")} conflicted` : "",
  ].filter(Boolean)

  const verdicts = changes.filter((change) => !change.scratch).map((change) => change.verified)
  const red = verdicts.filter((verdict) => verdict === "red").length
  const green = verdicts.filter((verdict) => verdict === "green").length

  const onTip = bookmarks.filter((bookmark) => bookmark.tip)
  const synced = onTip.flatMap((bookmark) => bookmark.remotes.filter((remote) => remote.synced))
  const stale = onTip.flatMap((bookmark) => bookmark.remotes.filter((remote) => !remote.synced))

  return [
    {
      id: "described",
      label: "described",
      state: untitled ? "todo" : "done",
      detail: untitled
        ? `${untitled} of ${plural(solid.length, "change")} ${untitled === 1 ? "has" : "have"} no description`
        : `${plural(solid.length, "change")} described`,
    },
    {
      id: "clean",
      label: "conflict-free",
      state: wrong.length ? "failed" : "done",
      detail: wrong.length ? wrong.join(", ") : "no conflicts, nothing divergent",
    },
    {
      id: "verified",
      label: "verified",
      state: red ? "failed" : green === verdicts.length && green > 0 ? "done" : "unknown",
      detail: red
        ? `${plural(red, "change")} red`
        : green === 0
          ? "the verify command has not run on it"
          : green === verdicts.length
            ? `${plural(green, "change")} green`
            : `${green} of ${plural(verdicts.length, "change")} green`,
    },
    {
      id: "bookmarked",
      label: "bookmarked",
      state: onTip.length ? "done" : "todo",
      detail: onTip.length ? onTip.map((bookmark) => bookmark.name).join(", ") : "no bookmark on its tip",
    },
    {
      id: "pushed",
      label: "pushed",
      state: synced.length ? "done" : "todo",
      detail: synced.length
        ? synced.map((remote) => remote.ref).join(", ")
        : stale.length
          ? `${stale.map((remote) => remote.remote).join(", ")} has an earlier change`
          : onTip.length
            ? "not pushed, or moved since the last push"
            : "nothing to push yet",
    },
  ]
}

function stageOf(steps: readonly Step[]): Stage {
  const state = (id: StepID) => steps.find((step) => step.id === id)?.state
  if (steps.some((step) => step.state === "failed")) return "blocked"
  if (state("described") !== "done") return "draft"
  if (state("pushed") === "done") return "pushed"
  if (state("bookmarked") === "done") return "bookmarked"
  return "ready"
}

/** The features as a section's rows: what the TUI lists, and what the detail view and the copy key give. */
export function featureRows(view: CiView): M.Row[] {
  const mark: Readonly<Record<StepState, string>> = { done: "✓", todo: "○", failed: "✖", unknown: "–" }
  return view.features.map((feature) => ({
    key: feature.key,
    tone: feature.tone,
    glyph: M.glyph[feature.tone],
    label: `${feature.wc ? "@ " : ""}${feature.name}`,
    detail: `${STAGES[feature.stage]} · ${plural(feature.changes.length, "change")} · ${feature.steps.map((step) => `${mark[step.state]} ${step.label}`).join(" ")}`,
    lines: [
      feature.title,
      `stage ${STAGES[feature.stage]}`,
      "",
      ...feature.steps.map((step) => `${mark[step.state]} ${step.label}: ${step.detail}`),
      "",
      ...feature.bases.map(
        (base) =>
          `base ${base.node ? `${M.short(base.node.change)} ${M.title(base.node.description)}` : M.short(base.id, 12)}${base.refs.length ? ` [${base.refs.join(", ")}]` : ""}${base.behind ? " (behind trunk)" : ""}`,
      ),
      ...feature.changes.map(
        (change) => `${M.nodeGlyph(change.node)} ${M.short(change.node.change)} ${change.scratch ? "(empty working copy)" : M.title(change.node.description)}${change.verified ? ` (${change.verified})` : ""}`,
      ),
      ...feature.bookmarks.map((bookmark) => {
        const remotes = bookmark.remotes.map((remote) => (remote.synced ? `= ${remote.remote}` : `${remote.remote} is elsewhere`))
        return `bookmark ${bookmark.name}${bookmark.conflict ? "??" : ""}: ${remotes.length ? remotes.join(", ") : "on no remote"}`
      }),
      ...feature.remotes.map((ref) => `remote bookmark ${ref}`),
      ...(feature.workspaces.length ? [`workspaces ${feature.workspaces.join(", ")}`] : []),
      ...(feature.tags.length ? [`tags ${feature.tags.join(", ")}`] : []),
      ...feature.diagnostics.map((d) => `${d.severity} ${d.code}: ${d.message}`),
    ],
    copy: feature.revset,
  }))
}

/** One line for the panel's header: how many features, and how many are in which stage. */
export function tally(view: CiView) {
  if (view.features.length === 0) return "no features"
  const counts = new Map<Stage, number>()
  for (const feature of view.features) counts.set(feature.stage, (counts.get(feature.stage) ?? 0) + 1)
  const stages = (Object.keys(STAGES) as Stage[]).flatMap((stage) => (counts.has(stage) ? [`${counts.get(stage)} ${STAGES[stage]}`] : []))
  return `${plural(view.features.length, "feature")} · ${stages.join(" · ")}`
}
