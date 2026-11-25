// The jj graph as the desktop app draws it: an SVG of lanes, edges and nodes
// over one row per revision. The geometry is dag.ts; this is how it looks.
//
// Shape says what a revision is, colour says what state it is in, and nothing
// is coloured by branch, because jj has no current branch:
//
//   @  working copy        a ring around a dot, green as in `jj log`
//   ●  change              a dot; hollow when the change is empty
//   ◆  immutable           a small diamond on a quiet spine
//   ⊗  conflict            red, with a cross; it does not block anything
//   ⧉  divergent           two offset dots: two commits claim the change
//
// A change the dry run rewrote, made or moved wears an orange ring, and its
// row says which ("rewritten", "new", "auto-rebased") and shows its commit
// changing underneath it (`a3d2→55e5`). Every state is also written in the
// row, so none is told by colour alone.
import { createMemo, createSignal, For, Show, type JSX } from "solid-js"
import type { Placement } from "./dag"
import * as M from "./model"

export interface GraphItem {
  readonly key: string
  readonly node: M.Node
  readonly status: M.PlanStatus | null
  /** The commit the change had before the dry run, when it changed. */
  readonly was?: string
  /** The verify command's verdict, when it ran. */
  readonly verified?: string
}

export interface GraphProps {
  readonly items: readonly GraphItem[]
  readonly placement: Placement
  /** The selected row's key. */
  readonly selected: string | undefined
  /** While picking: the change being moved and where it would go. */
  readonly pick: { readonly source: string; readonly target: string | null } | null
  /** The dry run moved changes back to an earlier operation, so "followed" reads "restored". */
  readonly rewound: boolean
  /** Rows that cannot be acted on are drawn as the past is: read-only. */
  readonly past: boolean
  readonly now: number
  /** The selected row's own menu, at its end. */
  readonly menu: (item: GraphItem) => JSX.Element
  readonly onRowClick: (key: string, event: MouseEvent) => void
  readonly onRowMenu: (key: string, event: MouseEvent) => void
  readonly onRowPointerDown: (key: string, event: PointerEvent) => void
}

const STATUS: Record<M.PlanStatus, string> = { new: "new", edited: "rewritten", followed: "auto-rebased" }

/** The change id as jj prints it: the shortest unique prefix bold, the rest quiet. */
export function ChangeId(props: { node: M.Node }) {
  const id = () => props.node.change.slice(0, Math.max(8, props.node.prefix.length))
  return (
    <span class="jjg-cid">
      <b>{id().slice(0, props.node.prefix.length)}</b>
      {id().slice(props.node.prefix.length)}
      <Show when={props.node.divergent}>
        <span class="jjg-cid-mark">??</span>
      </Show>
    </span>
  )
}

function Chips(props: { node: M.Node }) {
  return (
    <>
      <For each={props.node.workspaces.filter(() => !props.node.wc)}>
        {(name) => <span class="jjg-chip jjg-chip-ws">{name}@</span>}
      </For>
      <For each={props.node.bookmarks}>
        {(bookmark) => (
          <span class="jjg-chip jjg-chip-bm" classList={{ "is-conflict": !!bookmark.conflict }} title={`bookmark ${bookmark.name}`}>
            {bookmark.name}
            {bookmark.conflict ? "??" : ""}
          </span>
        )}
      </For>
      <For each={props.node.tags}>{(tag) => <span class="jjg-chip jjg-chip-tag">{tag}</span>}</For>
      <For each={props.node.remotes}>{(remote) => <span class="jjg-chip jjg-chip-remote">{remote}</span>}</For>
    </>
  )
}

/** The node's mark, centred on (0, 0). */
function Mark(props: { node: M.Node; status: M.PlanStatus | null }) {
  const node = () => props.node
  return (
    <>
      <circle class="jjg-halo" r={node().wc ? 9.5 : 7.5} />
      <Show when={props.status}>
        <circle class="jjg-plan-ring" classList={{ "is-followed": props.status === "followed" }} r={node().wc ? 11.5 : 9} />
      </Show>
      <Show
        when={!node().immutable}
        fallback={<rect class="jjg-mark jjg-mark-immutable" x="-3.6" y="-3.6" width="7.2" height="7.2" rx="1" transform="rotate(45)" />}
      >
        <Show
          when={node().wc}
          fallback={
            <Show
              when={node().conflict}
              fallback={
                <Show
                  when={node().divergent}
                  fallback={<circle class="jjg-mark" classList={{ "is-empty": node().empty, "is-hidden": node().hidden }} r={node().empty ? 4.25 : 5} />}
                >
                  <circle class="jjg-mark jjg-mark-divergent" cx="-2.25" r="4" />
                  <circle class="jjg-mark jjg-mark-divergent is-second" cx="2.25" r="4" />
                </Show>
              }
            >
              <circle class="jjg-mark jjg-mark-conflict" r="5.75" />
              <path class="jjg-mark-cross" d="M-2.4,-2.4L2.4,2.4M2.4,-2.4L-2.4,2.4" />
            </Show>
          }
        >
          <circle class="jjg-mark-wc-ring" classList={{ "is-conflict": node().conflict }} r="6.5" />
          <circle class="jjg-mark-wc-dot" classList={{ "is-conflict": node().conflict, "is-empty": node().empty }} r={node().empty ? 2.25 : 3.25} />
        </Show>
      </Show>
    </>
  )
}

export function Graph(props: GraphProps) {
  const byKey = createMemo(() => new Map(props.items.map((item) => [item.key, item])))
  const keyOf = createMemo(() => new Map(props.items.map((item) => [item.node.id, item.key])))
  // The selected change's own edges light up: what it sits on, and what sits on it.
  const lit = createMemo(() => (props.selected === undefined ? undefined : byKey().get(props.selected)?.node.id))
  // The hovered row, so its node's disc takes the row's colour too.
  const [hovered, setHovered] = createSignal<string>()
  const placed = (item: GraphItem) => props.placement.nodes.get(item.node.id)

  return (
    <div class="jjg-graph" style={{ height: `${props.placement.height}px`, "--jjg-text-x": `${props.placement.text}px` }}>
      <For each={props.items}>
        {(item, index) => {
          const node = () => item.node
          const at = () => placed(item)
          const title = () => M.title(node().description)
          const untitled = () => title() === "(no description)"
          const root = () => /^0+$/.test(node().id)
          const selected = () => props.selected === item.key
          const source = () => props.pick?.source === item.key
          const target = () => props.pick?.target === item.key
          return (
            <div
              role="option"
              data-row={index()}
              data-key={item.key}
              aria-selected={selected()}
              class="jjg-row"
              classList={{
                "is-mutable": !node().immutable,
                "is-immutable": node().immutable,
                "is-wc": node().wc,
                "is-selected": selected(),
                "is-source": source(),
                "is-target": target(),
                "is-conflict": node().conflict,
                "is-changed": item.status !== null,
              }}
              style={{ top: `${at()?.top ?? 0}px`, height: `${at()?.height ?? 0}px` }}
              onClick={(event) => props.onRowClick(item.key, event)}
              onContextMenu={(event) => props.onRowMenu(item.key, event)}
              onPointerDown={(event) => props.onRowPointerDown(item.key, event)}
              onPointerEnter={() => setHovered(item.key)}
              onPointerLeave={() => hovered() === item.key && setHovered(undefined)}
            >
              <Show
                when={!node().immutable}
                fallback={
                  <div class="jjg-line jjg-line-one">
                    <span class="jjg-title">{root() ? "root()" : title()}</span>
                    <Show when={!root()}>
                      <ChangeId node={node()} />
                    </Show>
                    <Chips node={node()} />
                  </div>
                }
              >
                <div class="jjg-line jjg-line-title">
                  <Show when={node().wc}>
                    <span class="jjg-at" title="the working copy">@</span>
                  </Show>
                  <span class="jjg-title" classList={{ "is-untitled": untitled() }}>
                    {untitled() ? "(no description set)" : title()}
                  </span>
                  <Chips node={node()} />
                  <span class="jjg-age" title={node().time}>
                    {M.ago(node().time, props.now)}
                  </span>
                </div>
                <div class="jjg-line jjg-line-meta">
                  <ChangeId node={node()} />
                  <Show
                    when={item.was}
                    fallback={<span class="jjg-commit">{node().id.slice(0, 8)}</span>}
                  >
                    {(was) => (
                      <span class="jjg-commit is-swapped" title={`commit ${was()} → ${node().id}`}>
                        {was().slice(0, 4)}→{node().id.slice(0, 4)}
                      </span>
                    )}
                  </Show>
                  <Show when={node().conflict}>
                    <span class="jjg-flag is-conflict" title="jj records the conflict in the change; nothing is blocked">
                      conflict
                    </span>
                  </Show>
                  <Show when={node().divergent}>
                    <span class="jjg-flag is-divergent">divergent</span>
                  </Show>
                  <Show when={item.status}>
                    {(status) => (
                      <span class="jjg-flag is-plan">{status() === "followed" && props.rewound ? "restored" : STATUS[status()]}</span>
                    )}
                  </Show>
                  <Show when={item.verified === "green" || item.verified === "red"}>
                    <span class="jjg-flag" classList={{ "is-green": item.verified === "green", "is-red": item.verified === "red" }}>
                      {item.verified}
                    </span>
                  </Show>
                  <span class="jjg-fact">
                    {node().empty ? "empty" : `${node().files} file${node().files === 1 ? "" : "s"}`}
                  </span>
                </div>
              </Show>
              <Show when={selected() && !props.pick}>
                <div class="jjg-row-menu" onClick={(event) => event.stopPropagation()} onPointerDown={(event) => event.stopPropagation()}>
                  {props.menu(item)}
                </div>
              </Show>
            </div>
          )
        }}
      </For>
      <svg
        class="jjg-svg"
        width={props.placement.text}
        height={props.placement.height}
        viewBox={`0 0 ${props.placement.text} ${props.placement.height}`}
        aria-hidden="true"
      >
        <g class="jjg-edges">
          <For each={props.placement.edges}>
            {(edge) => (
              <path
                d={edge.d}
                class="jjg-edge"
                classList={{
                  "is-trunk": edge.trunk,
                  "is-indirect": edge.kind === "indirect",
                  "is-stub": edge.kind === "stub",
                  "is-lit": lit() !== undefined && (edge.from === lit() || edge.to === lit()),
                  "is-picked":
                    props.pick !== null &&
                    (keyOf().get(edge.from) === props.pick.source || (edge.to !== null && keyOf().get(edge.to) === props.pick.source)),
                }}
              />
            )}
          </For>
        </g>
        <g class="jjg-nodes">
          <For each={props.items}>
            {(item) => {
              const at = () => placed(item)
              return (
                <Show when={at()}>
                  {(spot) => (
                    <g
                      class="jjg-node"
                      classList={{
                        "is-wc": item.node.wc,
                        "is-immutable": item.node.immutable,
                        "is-selected": props.selected === item.key,
                        "is-hover": hovered() === item.key,
                        "is-source": props.pick?.source === item.key,
                        "is-target": props.pick?.target === item.key,
                        "is-changed": item.status !== null,
                        "is-past": props.past,
                      }}
                      transform={`translate(${spot().x},${spot().y})`}
                    >
                      <Mark node={item.node} status={item.status} />
                    </g>
                  )}
                </Show>
              )
            }}
          </For>
        </g>
      </svg>
    </div>
  )
}
