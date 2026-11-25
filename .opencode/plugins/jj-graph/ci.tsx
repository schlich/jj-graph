// The CI section of the desktop app's jj graph panel (panel.tsx): the
// repository's work in progress as features, and for the selected feature the
// jj objects that say how far it is from shipping (features.ts). The panel
// reads it through the same jj-graph RPC as the graph, with the CI view's own
// revset, so it shows the dry-run plan's preview while one is open.
//
// It only reads. A change's title shows that change in the Graph section,
// where every operation is.
import { createMemo, For, Show } from "solid-js"
import * as F from "./features"
import { ChangeId } from "./graph"
import * as M from "./model"
import type { Ctx } from "./panel"

const MARKS: Readonly<Record<F.StepState, string>> = { done: "✓", todo: "○", failed: "✖", unknown: "–" }
const STATES: Readonly<Record<F.StepState, string>> = { done: "done", todo: "to do", failed: "failed", unknown: "not known" }

export interface FeaturesProps {
  readonly ctx: Ctx
  readonly features: readonly F.Feature[]
  /** The selected feature's key. */
  readonly selected: string | undefined
  readonly now: number
  readonly onSelect: (key: string) => void
  /** Show a change in the Graph section. */
  readonly onShow: (key: string) => void
  readonly onCopy: (text: string) => void
}

export function Features(props: FeaturesProps) {
  const ctx = props.ctx
  const byKey = createMemo(() => new Map(props.features.map((feature) => [feature.key, feature])))
  const now = () => props.now
  const show = (key: string) => props.onShow(key)
  const copy = async (text: string) => props.onCopy(text)

  return (
    <For each={props.features}>
      {(feature, position) => {
        const on = () => props.selected === feature.key
        return (
          <section
            role="option"
            data-row={position()}
            data-key={feature.key}
            aria-selected={on()}
            class="jjc-card"
            classList={{ "is-on": on() }}
            onClick={() => props.onSelect(feature.key)}
          >
            <div class="jjc-card-head">
              <span class={`jjc-card-glyph jjg-tone-${feature.tone}`} aria-hidden="true">
                {M.glyph[feature.tone]}
              </span>
              <Show when={feature.wc}>
                <span class="jjg-at" title="the working copy is in this feature">
                  @
                </span>
              </Show>
              <span class="jjc-card-name" classList={{ "is-bookmark": feature.tip.bookmarks.length > 0 }}>
                {feature.name}
              </span>
              <span class={`jjc-stage is-${feature.stage}`}>{F.STAGES[feature.stage]}</span>
              <span class="jjg-age" title={feature.tip.time}>
                {M.ago(feature.tip.time, now())}
              </span>
            </div>
            <Show when={feature.name !== feature.title}>
              <div class="jjc-card-title">{feature.title}</div>
            </Show>
            <Show
              when={on()}
              fallback={
                <ol class="jjc-steps" aria-label="Pipeline">
                  <For each={feature.steps}>
                    {(step) => (
                      <li class={`jjc-step is-${step.state}`} title={`${step.label}: ${step.detail}`}>
                        <span class="jjc-step-mark" aria-hidden="true">
                          {MARKS[step.state]}
                        </span>
                        {step.label}
                        <span class="jjc-sr"> ({STATES[step.state]})</span>
                      </li>
                    )}
                  </For>
                </ol>
              }
            >
              <Objects feature={feature} />
            </Show>
          </section>
        )
      }}
    </For>
  )

  /** The selected feature, opened: its pipeline step by step, then every jj object it is made of. */
  function Objects(objectProps: { feature: F.Feature }) {
    const feature = () => objectProps.feature
    const titleOf = (node: M.Node) => (/^0+$/.test(node.id) ? "root()" : M.title(node.description))
    return (
      <div class="jjc-objects">
        <ol class="jjc-pipeline" aria-label="Pipeline">
          <For each={feature().steps}>
            {(step) => (
              <li class={`jjc-stepline is-${step.state}`}>
                <span class="jjc-step-mark" aria-hidden="true">
                  {MARKS[step.state]}
                </span>
                <span class="jjc-stepline-label">
                  {step.label}
                  <span class="jjc-sr"> ({STATES[step.state]})</span>
                </span>
                <span class="jjc-stepline-detail">{step.detail}</span>
              </li>
            )}
          </For>
        </ol>

        <Group title="Base" count={feature().bases.length}>
          <For each={feature().bases} fallback={<p class="jjc-none">root(): it stands on nothing.</p>}>
            {(base) => (
              <div class="jjc-object">
                <span class="jjc-object-mark" aria-hidden="true">
                  {base.feature ? "○" : "◆"}
                </span>
                <span class="jjc-object-body">
                  <Show when={base.node} fallback={<code>{M.short(base.id, 12)}</code>}>
                    {(node) => (
                      <button type="button" class="jjg-link jjc-object-title" onClick={() => show(M.rowKey(node()))}>
                        {titleOf(node())}
                      </button>
                    )}
                  </Show>
                  <span class="jjc-object-facts">
                    <Show when={base.node}>{(node) => <ChangeId node={node()} />}</Show>
                    <For each={base.refs}>{(ref) => <span class="jjg-chip jjg-chip-remote">{ref}</span>}</For>
                    <Show when={base.feature}>
                      {(key) => (
                        <button
                          type="button"
                          class="jjg-link"
                          title="Select the feature it is stacked on"
                          onClick={(event) => {
                            event.stopPropagation()
                            props.onSelect(key())
                          }}
                        >
                          stacked on {byKey().get(key())?.name ?? "another feature"}
                        </button>
                      )}
                    </Show>
                    <Show when={base.behind}>
                      <span class="jjg-flag is-divergent" title="Immutable history has newer commits: a rebase would bring it up to date">
                        behind trunk
                      </span>
                    </Show>
                  </span>
                </span>
              </div>
            )}
          </For>
        </Group>

        <Group title="Changes" count={feature().changes.length}>
          <For each={feature().changes}>
            {(change) => {
              const node = () => change.node
              const untitled = () => node().description.trim() === ""
              return (
                <div class="jjc-object">
                  <span class="jjc-object-mark" classList={{ "is-wc": node().wc, "is-conflict": node().conflict }} aria-hidden="true">
                    {M.nodeGlyph(node())}
                  </span>
                  <span class="jjc-object-body">
                    <button
                      type="button"
                      class="jjg-link jjc-object-title"
                      classList={{ "is-untitled": untitled() }}
                      title="Show it in the jj graph"
                      onClick={() => show(change.key)}
                    >
                      {untitled() ? (change.scratch ? "(empty working copy)" : "(no description set)") : M.title(node().description)}
                    </button>
                    <span class="jjc-object-facts">
                      <ChangeId node={node()} />
                      <span class="jjg-commit">{node().id.slice(0, 8)}</span>
                      <Show when={node().conflict}>
                        <span class="jjg-flag is-conflict">conflict</span>
                      </Show>
                      <Show when={node().divergent}>
                        <span class="jjg-flag is-divergent">divergent</span>
                      </Show>
                      <Show when={change.verified === "green" || change.verified === "red"}>
                        <span class="jjg-flag" classList={{ "is-green": change.verified === "green", "is-red": change.verified === "red" }}>
                          {change.verified}
                        </span>
                      </Show>
                      <span class="jjg-fact">{node().empty ? "empty" : `${node().files} file${node().files === 1 ? "" : "s"}`}</span>
                      <span class="jjg-age" title={node().time}>
                        {M.ago(node().time, now())}
                      </span>
                    </span>
                  </span>
                </div>
              )
            }}
          </For>
        </Group>

        <Group title="Bookmarks" count={feature().bookmarks.length + feature().remotes.length}>
          <For each={feature().bookmarks} fallback={<Show when={feature().remotes.length === 0}><p class="jjc-none">None. A bookmark on its tip is what a push takes.</p></Show>}>
            {(bookmark) => (
              <div class="jjc-object">
                <span class="jjc-object-mark" aria-hidden="true">
                  ⚑
                </span>
                <span class="jjc-object-body">
                  <span class="jjc-object-title">
                    <span class="jjg-chip jjg-chip-bm" classList={{ "is-conflict": bookmark.conflict }}>
                      {bookmark.name}
                      {bookmark.conflict ? "??" : ""}
                    </span>
                    <Show when={!bookmark.tip}>
                      <span class="jjg-fact"> below the tip</span>
                    </Show>
                  </span>
                  <span class="jjc-object-facts">
                    <For
                      each={bookmark.remotes}
                      fallback={<span class="jjg-fact">on no remote: not pushed, or moved since the last push</span>}
                    >
                      {(remote) => (
                        <Show
                          when={remote.synced}
                          fallback={
                            <span class="jjg-flag is-divergent" title={`${remote.ref} is on ${remote.at ? M.title(remote.at.node.description) : "another commit"}`}>
                              {remote.remote} is at {remote.at ? M.short(remote.at.node.change) : "another commit"}
                            </span>
                          }
                        >
                          <span class="jjg-flag is-green" title={`${remote.ref} is on the same commit`}>
                            = {remote.remote}
                          </span>
                        </Show>
                      )}
                    </For>
                  </span>
                </span>
              </div>
            )}
          </For>
          <For each={feature().remotes}>
            {(ref) => (
              <div class="jjc-object">
                <span class="jjc-object-mark" aria-hidden="true">
                  ⚐
                </span>
                <span class="jjc-object-body">
                  <span class="jjc-object-title">
                    <span class="jjg-chip jjg-chip-remote">{ref}</span>
                  </span>
                  <span class="jjc-object-facts">
                    <span class="jjg-fact">a remote bookmark with no local one</span>
                  </span>
                </span>
              </div>
            )}
          </For>
        </Group>

        <Show when={feature().workspaces.length > 0}>
          <Group title="Workspaces" count={feature().workspaces.length}>
            <div class="jjc-chips">
              <For each={feature().workspaces}>
                {(workspace) => (
                  <span class="jjg-chip" classList={{ "jjg-chip-wc": workspace === "@", "jjg-chip-ws": workspace !== "@" }}>
                    {workspace === "@" ? "@ this working copy" : `${workspace}@`}
                  </span>
                )}
              </For>
            </div>
          </Group>
        </Show>

        <Show when={feature().tags.length > 0}>
          <Group title="Tags" count={feature().tags.length}>
            <div class="jjc-chips">
              <For each={feature().tags}>{(tag) => <span class="jjg-chip jjg-chip-tag">{tag}</span>}</For>
            </div>
          </Group>
        </Show>

        <Show when={feature().diagnostics.length > 0}>
          <Group title="jjr" count={feature().diagnostics.length}>
            <For each={feature().diagnostics}>
              {(diagnostic) => (
                <div class="jjc-object">
                  <span
                    class={`jjc-object-mark jjg-tone-${diagnostic.severity === "error" ? "error" : diagnostic.severity === "warning" ? "warn" : "idle"}`}
                    aria-hidden="true"
                  >
                    {M.glyph[diagnostic.severity === "error" ? "error" : diagnostic.severity === "warning" ? "warn" : "idle"]}
                  </span>
                  <span class="jjc-object-body">
                    <span class="jjc-diagnostic">{diagnostic.message}</span>
                    <span class="jjc-object-facts">
                      <span class="jjg-fact">{diagnostic.code}</span>
                    </span>
                  </span>
                </div>
              )}
            </For>
          </Group>
        </Show>

        <div class="jjg-change-actions">
          <ctx.ui.Button size="small" onClick={() => show(feature().key)}>
            Show in the graph
          </ctx.ui.Button>
          <ctx.ui.Button size="small" variant="ghost" onClick={() => void copy(feature().revset)}>
            Copy revset
          </ctx.ui.Button>
        </div>
      </div>
    )
  }
}

function Group(props: { title: string; count: number; children: unknown }) {
  return (
    <div class="jjc-group">
      <h4 class="jjc-group-title">
        {props.title}
        <span class="jjc-group-count">{props.count}</span>
      </h4>
      {props.children as never}
    </div>
  )
}
