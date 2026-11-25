// The desktop graph's dialogs, in the app's own frame, buttons and code view:
// writing a description, choosing a revset, splitting a change by files,
// reading a diff, and a change's evolution with a way back to any version.
// Each says what it will dry-run; none writes anything itself.
import type { DialogHandle, Plugin } from "@opencode/plugin/gui"
import { createResource, createSignal, For, Show } from "solid-js"
import * as M from "./model"
import type { Version } from "./tools"

type Ctx = Parameters<Plugin.Setup>[0]

/** Enter submits a one-line field; a multi-line one takes Ctrl/⌘+Enter. Never while an IME composes. */
function submitKey(event: KeyboardEvent, multiline: boolean) {
  if (event.key !== "Enter" || event.isComposing) return false
  return multiline ? event.ctrlKey || event.metaKey : !event.shiftKey
}

export function TextDialog(props: {
  ctx: Ctx
  dialog: DialogHandle
  title: string
  description?: string
  value?: string
  placeholder?: string
  multiline?: boolean
  confirm?: string
  /** Shown under the field: the command this will dry-run, as it is typed. */
  preview?: (text: string) => string
  onSubmit: (text: string) => void
}) {
  const ui = props.ctx.ui
  const [text, setText] = createSignal(props.value ?? "")
  const submit = () => {
    props.dialog.close()
    props.onSubmit(text())
  }
  return (
    <ui.Dialog
      title={props.title}
      description={props.description}
      size={props.multiline ? "large" : "fit"}
      footer={
        <>
          <ui.Button variant="ghost" onClick={() => props.dialog.close()}>
            Cancel
          </ui.Button>
          <ui.Button variant="contrast" onClick={submit}>
            {props.confirm ?? "Dry run"}
          </ui.Button>
        </>
      }
    >
      <div class="jjg-dialog">
        <Show
          when={props.multiline}
          fallback={
            <input
              class="jjg-field"
              value={text()}
              placeholder={props.placeholder}
              spellcheck={false}
              autocomplete="off"
              autofocus
              ref={(element) => queueMicrotask(() => element.select())}
              onInput={(event) => setText(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (submitKey(event, false)) {
                  event.preventDefault()
                  submit()
                }
              }}
            />
          }
        >
          <textarea
            class="jjg-field jjg-field-area"
            value={text()}
            placeholder={props.placeholder}
            spellcheck
            autofocus
            ref={(element) => queueMicrotask(() => element.focus())}
            onInput={(event) => setText(event.currentTarget.value)}
            onKeyDown={(event) => {
              if (submitKey(event, true)) {
                event.preventDefault()
                submit()
              }
            }}
          />
          <p class="jjg-dialog-note">Ctrl+Enter or ⌘+Enter to dry-run.</p>
        </Show>
        <Show when={props.preview}>
          {(preview) => <code class="jjg-dialog-command">{preview()(text())}</code>}
        </Show>
      </div>
    </ui.Dialog>
  )
}

export function RevsetDialog(props: {
  ctx: Ctx
  dialog: DialogHandle
  value: string
  fallback: string
  onSubmit: (revset: string) => void
}) {
  const ui = props.ctx.ui
  const [text, setText] = createSignal(props.value)
  const done = (revset: string) => {
    props.dialog.close()
    props.onSubmit(revset.trim())
  }
  return (
    <ui.Dialog
      title="Revset"
      description="Which revisions the graph draws. jj-graph draws at most 400."
      footer={
        <>
          <ui.Button variant="ghost" onClick={() => done("")}>
            Use the default
          </ui.Button>
          <ui.Button variant="contrast" onClick={() => done(text())}>
            Draw
          </ui.Button>
        </>
      }
    >
      <div class="jjg-dialog">
        <input
          class="jjg-field"
          value={text()}
          placeholder={props.fallback}
          spellcheck={false}
          autocomplete="off"
          autofocus
          ref={(element) => queueMicrotask(() => element.select())}
          onInput={(event) => setText(event.currentTarget.value)}
          onKeyDown={(event) => {
            if (submitKey(event, false)) {
              event.preventDefault()
              done(text())
            }
          }}
        />
        <p class="jjg-dialog-note">
          Empty draws your <code>revsets.log</code>: <code>{props.fallback}</code>
        </p>
      </div>
    </ui.Dialog>
  )
}

export function SplitDialog(props: {
  ctx: Ctx
  dialog: DialogHandle
  node: M.Node
  onSubmit: (message: string, paths: readonly string[]) => void
}) {
  const ui = props.ctx.ui
  const [chosen, setChosen] = createSignal<ReadonlySet<string>>(new Set())
  const [message, setMessage] = createSignal(M.title(props.node.description) === "(no description)" ? "" : M.title(props.node.description))
  const toggle = (path: string, on: boolean) => {
    const next = new Set(chosen())
    if (on) next.add(path)
    else next.delete(path)
    setChosen(next)
  }
  const ready = () => chosen().size > 0 && chosen().size < props.node.paths.length
  return (
    <ui.Dialog
      title={`Split ${M.short(props.node.change)}`}
      description="The files you tick become a change of their own, under this one; the rest stay here."
      size="large"
      footer={
        <>
          <ui.Button variant="ghost" onClick={() => props.dialog.close()}>
            Cancel
          </ui.Button>
          <ui.Button
            variant="contrast"
            disabled={!ready()}
            onClick={() => {
              props.dialog.close()
              props.onSubmit(message().trim() || "(split)", [...chosen()])
            }}
          >
            Dry run
          </ui.Button>
        </>
      }
    >
      <div class="jjg-dialog">
        <label class="jjg-dialog-label" for="jjg-split-message">
          Description of the new change
        </label>
        <input
          id="jjg-split-message"
          class="jjg-field"
          value={message()}
          spellcheck
          onInput={(event) => setMessage(event.currentTarget.value)}
        />
        <fieldset class="jjg-files">
          <legend class="jjg-dialog-label">Files</legend>
          <For each={props.node.paths}>
            {(path) => (
              <label class="jjg-file">
                <input type="checkbox" checked={chosen().has(path)} onChange={(event) => toggle(path, event.currentTarget.checked)} />
                <span>{path}</span>
              </label>
            )}
          </For>
        </fieldset>
        <Show when={chosen().size === props.node.paths.length}>
          <p class="jjg-dialog-note">Leave at least one file here, or nothing is split.</p>
        </Show>
      </div>
    </ui.Dialog>
  )
}

export function DiffDialog(props: {
  ctx: Ctx
  dialog: DialogHandle
  node: M.Node
  load: (mode: "stat" | "diff") => Promise<string>
}) {
  const ui = props.ctx.ui
  const [mode, setMode] = createSignal<"stat" | "diff">("diff")
  const [text] = createResource(mode, (value) => props.load(value).catch((error: unknown) => `${failure(error)}`))
  return (
    <ui.Dialog
      title={`${M.short(props.node.change)} · ${M.title(props.node.description)}`}
      size="x-large"
      footer={
        <>
          <ui.Button variant="ghost" onClick={() => setMode(mode() === "diff" ? "stat" : "diff")}>
            {mode() === "diff" ? "Files only" : "Full diff"}
          </ui.Button>
          <ui.Button variant="contrast" onClick={() => props.dialog.close()}>
            Close
          </ui.Button>
        </>
      }
    >
      <Show when={!text.loading} fallback={<ui.Loader size="large" />}>
        <ui.Code content={text() ?? ""} language={mode() === "diff" ? "diff" : undefined} />
      </Show>
    </ui.Dialog>
  )
}

export function EvologDialog(props: {
  ctx: Ctx
  dialog: DialogHandle
  node: M.Node
  /** Restoring needs the present and a change that can be rewritten. */
  restorable: boolean
  now: number
  load: () => Promise<readonly Version[]>
  onRestore: (version: Version) => void
}) {
  const ui = props.ctx.ui
  const [versions] = createResource(() => props.load())
  return (
    <ui.Dialog
      title={`Evolution of ${M.short(props.node.change)}`}
      description="One change, every commit it has been. Its id never changed; jj kept each version."
      size="large"
      footer={
        <ui.Button variant="contrast" onClick={() => props.dialog.close()}>
          Close
        </ui.Button>
      }
    >
      <Show when={!versions.loading} fallback={<ui.Loader size="large" />}>
        <Show when={!versions.error} fallback={<p class="jjg-dialog-note">{failure(versions.error)}</p>}>
          <ol class="jjg-versions">
            <For each={versions()}>
              {(version, index) => (
                <li class="jjg-version" classList={{ "is-current": index() === 0 }}>
                  <span class="jjg-version-dot" aria-hidden="true" />
                  <div class="jjg-version-body">
                    <div class="jjg-version-head">
                      <code>{version.commit.slice(0, 8)}</code>
                      <span class="jjg-version-title">{version.description || "(no description)"}</span>
                      <span class="jjg-age">{index() === 0 ? "current" : M.ago(version.time, props.now)}</span>
                    </div>
                    <div class="jjg-version-op">{version.operation ?? "made outside jj"}</div>
                  </div>
                  <Show when={index() > 0 && props.restorable}>
                    <ui.Button
                      size="small"
                      variant="ghost"
                      onClick={() => {
                        props.dialog.close()
                        props.onRestore(version)
                      }}
                    >
                      Restore
                    </ui.Button>
                  </Show>
                </li>
              )}
            </For>
          </ol>
        </Show>
      </Show>
    </ui.Dialog>
  )
}

/** What a failed call says: jj-graph's reason, else the error's message. */
export function failure(error: unknown): string {
  const value = error as { data?: { reason?: string }; message?: string } | undefined
  return value?.data?.reason ?? value?.message ?? String(error)
}
