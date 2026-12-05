// Desktop part of the workflow views, which jj-graph's desktop plugin
// (../gui.tsx) sets up: the workflow around a session in the desktop app. A
// composer pill sums it up, as the TUI's sidebar section does, and opens the
// panel at a section; a "Workflow" tab in the session's side region lists every
// row of every section, as the TUI's panel does (`/workflow`, the command
// palette, or the region's + menu). Both read the server part (server.ts)
// through the client the TUI uses (client.ts) and draw the same views
// (views.ts).
import {
  Command,
  ComposerPill,
  createKeyed,
  MenuItem,
  Panel,
  Style,
  type ComposerPillTone,
  type Plugin,
  type IconName,
  type MountedSession,
  type PanelTab,
} from "@opencode/plugin/gui";
import {
  createMemo,
  createSignal,
  Index,
  on,
  createEffect,
  onCleanup,
  Show,
  type Accessor,
} from "solid-js";
import {
  createWorkflowClient,
  type Watch,
  type WorkflowClient,
} from "./client";
import * as M from "./model";
import { perform, type Dialogs } from "./perform";
import { WorkflowStatus, type Notice } from "./rpc";
import {
  buildViews,
  overview,
  TITLES,
  visibleSections,
  type SectionID,
  type View,
  type Views,
} from "./views";
import css from "./gui.css?inline";

type Ctx = Parameters<Plugin.Setup>[0];

// jj-graph's own tab, command and menu item are "main" and "open".
const TAB = "workflow";
const TITLE = "Workflow";

/** A request, from the pill, to show one section; `at` makes a repeat a change. */
interface Request {
  readonly section: SectionID;
  readonly at: number;
}

const pillTone: Readonly<Record<M.Tone, ComposerPillTone | undefined>> = {
  ok: "success",
  warn: "warning",
  error: "danger",
  busy: undefined,
  idle: undefined,
};

const toneIcon: Readonly<Record<M.Tone, IconName>> = {
  ok: "circle-check",
  warn: "warning",
  error: "circle-x",
  busy: "status-active",
  idle: "status",
};

function views(watch: Watch | undefined, now: number): Views {
  return buildViews(
    watch?.snapshot(),
    watch?.error(),
    watch?.extra() ?? [],
    now,
  );
}

/** The tone a section tab flags: what needs a look. */
function badge(view: View): M.Tone | undefined {
  const tone = view.summary?.tone;
  return tone === "error" || tone === "warn" || tone === "busy"
    ? tone
    : undefined;
}

function useClock(interval: number): Accessor<number> {
  const [now, setNow] = createSignal(Date.now());
  const timer = setInterval(() => setNow(Date.now()), interval);
  onCleanup(() => clearInterval(timer));
  return now;
}

function announce(ctx: Ctx, notice: Notice) {
  const error = notice.variant === "error";
  ctx.toast.show({
    variant: error
      ? "error"
      : notice.variant === "success"
        ? "success"
        : "default",
    title: notice.title,
    description: notice.message,
    duration: error ? 10_000 : 5_000,
  });
  // Every window runs this; the id lets only the first one notify.
  if (error)
    void ctx.attention.notify({
      title: notice.title,
      message: notice.message,
      variant: "error",
      id: notice.id,
    });
}

/** The desktop app's dialogs and toasts for carrying out an action (perform.ts). */
function guiDialogs(ctx: Ctx): Dialogs {
  const plain = (title: string) => title.replace(/…$/, "");
  return {
    prompt: (input, action) =>
      ctx.dialogs.prompt({
        title: input.title,
        description: `${plain(action.title)} · ${action.command}${input.optional ? " · empty leaves it out" : ""}`,
        placeholder: input.placeholder,
        value: input.initial,
        submit: "Next",
      }),
    choose: (input, choices) =>
      ctx.dialogs.select<string>({
        title: input.title,
        options: choices.map((choice) => ({
          title: choice.title,
          value: choice.value,
        })),
      }),
    confirm: (action) =>
      ctx.dialogs.confirm({
        title: `${plain(action.title)}?`,
        description: `${action.confirm} (${action.command})`,
        confirm: action.label,
        danger: action.danger,
      }),
    started: (action, log) =>
      ctx.toast.show({
        variant: "loading",
        title: `Started: ${plain(action.title)}`,
        description: log ? `Output: ${log}` : action.command,
        duration: 4_000,
      }),
    show: (action, output) =>
      void ctx.dialogs.alert({
        title: plain(action.title),
        // The tail is what matters for a terminal's output.
        description: output.split("\n").slice(-60).join("\n"),
      }),
    failed: (action, reason) =>
      ctx.toast.show({
        variant: "error",
        title: `Did not ${action.label}`,
        description: reason,
        duration: 8_000,
      }),
  };
}

function WorkflowPanel(props: {
  ctx: Ctx;
  client: WorkflowClient;
  session: MountedSession;
  request: Accessor<Request | undefined>;
}) {
  const ctx = props.ctx;
  const ui = ctx.ui;
  const [watch, setWatch] = createSignal<Watch>();
  createKeyed(
    () => props.session.directory,
    (directory) => {
      const lease = props.client.watch(directory);
      setWatch(() => lease.watch);
      onCleanup(lease.release);
    },
  );
  const now = useClock(1_000);
  const all = createMemo(() => views(watch(), now()));
  const visible = createMemo(() => visibleSections(all()));
  const [chosen, setChosen] = createSignal<SectionID>(
    props.request()?.section ?? "vcs",
  );
  const [expanded, setExpanded] = createSignal<string>();
  createEffect(
    on(
      props.request,
      (request) => {
        if (!request) return;
        setChosen(request.section);
        setExpanded(undefined);
      },
      { defer: true },
    ),
  );
  const section = createMemo(() =>
    visible().includes(chosen()) ? chosen() : (visible()[0] ?? "vcs"),
  );
  const rows = createMemo(() => all()[section()].rows);
  const updated = createMemo(() => {
    const at = all()[section()].updated;
    return at === undefined
      ? undefined
      : `updated ${M.duration(now() - at)} ago`;
  });
  const show = (id: SectionID) => {
    setChosen(id);
    setExpanded(undefined);
  };
  const copy = async (value: string) => {
    await ctx.system.copy(value);
    ctx.toast.show({
      variant: "success",
      title: "Copied",
      description: value.slice(0, 120),
      duration: 2_500,
    });
  };
  const dialogs = guiDialogs(ctx);
  const act = (action: M.RowAction) => perform(action, watch(), dialogs);
  const sectionActions = createMemo(() => all()[section()].actions ?? []);

  return (
    <div class="wfs" style={{ "--wfs-mono": ctx.appearance.font("mono") }}>
      <header class="wfs-head">
        <div class="wfs-title">
          <strong>{TITLE}</strong>
          <span class="wfs-muted">{M.basename(props.session.directory)}</span>
        </div>
        <div class="wfs-tools">
          <Show when={updated()}>
            {(text) => <span class="wfs-muted wfs-small">{text()}</span>}
          </Show>
          <ui.Tooltip value="Refresh this section (shift: every section)">
            <ui.IconButton
              icon="refresh"
              label="Refresh"
              variant="ghost"
              size="small"
              onClick={(event) =>
                watch()?.refresh(event.shiftKey ? undefined : section())
              }
            />
          </ui.Tooltip>
        </div>
      </header>
      <div class="wfs-tabs" role="tablist">
        <Index each={visible()}>
          {(id) => (
            <button
              type="button"
              role="tab"
              class="wfs-tab"
              aria-selected={id() === section()}
              onClick={() => show(id())}
            >
              {TITLES[id()]}
              <Show when={badge(all()[id()])}>
                {(tone) => (
                  <span class={`wfs-glyph wfs-${tone()}`}>
                    {M.glyph[tone()]}
                  </span>
                )}
              </Show>
            </button>
          )}
        </Index>
      </div>
      <Show when={sectionActions().length > 0}>
        <div class="wfs-actions wfs-section-actions">
          <Index each={sectionActions()}>
            {(action) => (
              <ui.Tooltip value={action().command}>
                <ui.Button
                  size="small"
                  variant="ghost"
                  onClick={() => void act(action())}
                >
                  {action().label}
                </ui.Button>
              </ui.Tooltip>
            )}
          </Index>
        </div>
      </Show>
      <ul class="wfs-rows" role="tabpanel">
        <Index each={rows()}>
          {(row, index) => {
            const open = () => expanded() === row().key;
            // A group's heading goes above its first row.
            const heading = () => {
              const group = row().group;
              return group !== undefined && group !== rows()[index - 1]?.group
                ? group
                : undefined;
            };
            return (
              <>
              <Show when={heading()}>
                {(text) => (
                  <li class="wfs-group" role="presentation">
                    {text()}
                  </li>
                )}
              </Show>
              <li class="wfs-row" data-open={open()}>
                <div class="wfs-line">
                  <button
                    type="button"
                    class="wfs-summary"
                    aria-expanded={open()}
                    onClick={() => setExpanded(open() ? undefined : row().key)}
                  >
                    <span class={`wfs-glyph wfs-${row().tone}`}>
                      {M.glyph[row().tone]}
                    </span>
                    <span class="wfs-label">{row().label}</span>
                    <Show when={row().detail}>
                      {(detail) => <span class="wfs-detail">{detail()}</span>}
                    </Show>
                  </button>
                  <Show when={row().url}>
                    {(url) => (
                      <ui.Tooltip value="Open in the browser">
                        <ui.IconButton
                          icon="square-arrow-top-right"
                          label="Open in the browser"
                          variant="ghost-muted"
                          size="small"
                          onClick={() => ctx.system.openExternal(url())}
                        />
                      </ui.Tooltip>
                    )}
                  </Show>
                </div>
                <Show when={open()}>
                  <div class="wfs-body">
                    <Show when={row().detail}>
                      {(detail) => <p class="wfs-muted">{detail()}</p>}
                    </Show>
                    <Index each={row().lines ?? []}>
                      {(line) => <p class="wfs-text">{line()}</p>}
                    </Index>
                    <div class="wfs-actions">
                      <Index each={row().actions ?? []}>
                        {(action) => (
                          <ui.Tooltip value={action().command}>
                            <ui.Button
                              size="small"
                              variant={action().danger ? "danger" : "neutral"}
                              onClick={() => void act(action())}
                            >
                              {action().label}
                            </ui.Button>
                          </ui.Tooltip>
                        )}
                      </Index>
                      <Show when={row().url}>
                        {(url) => (
                          <ui.Button
                            size="small"
                            variant="ghost"
                            icon="square-arrow-top-right"
                            onClick={() => ctx.system.openExternal(url())}
                          >
                            Open
                          </ui.Button>
                        )}
                      </Show>
                      <ui.Button
                        size="small"
                        variant="ghost"
                        icon="copy"
                        onClick={() =>
                          void copy(row().url ?? row().copy ?? row().label)
                        }
                      >
                        Copy
                      </ui.Button>
                    </div>
                  </div>
                </Show>
              </li>
              </>
            );
          }}
        </Index>
      </ul>
    </div>
  );
}

/** Add the workflow views to the desktop app; the result stops them. */
export function setupWorkflow(ctx: Ctx): () => void {
  {
    ctx.add(Style, css);
    const client = createWorkflowClient({
      rpc: () => ctx.client.rpc(WorkflowStatus),
      notice: (notice) => announce(ctx, notice),
      // OpenCode's own shells, as the TUI lists them from its data.
      extra: async (directory, signal) =>
        (
          await ctx.client.shell.list({ location: { directory } }, { signal })
        ).data.map(M.shellJob),
    });
    const key = `${ctx.id}:${TAB}`;
    const [request, setRequest] = createSignal<Request>();
    const now = useClock(15_000);

    // The routed session's directory stays watched, for its composer pill.
    const [watches, setWatches] = createSignal<ReadonlyMap<string, Watch>>(
      new Map(),
    );
    createKeyed(
      () => ctx.sessions.current()?.directory,
      (directory) => {
        const lease = client.watch(directory);
        setWatches((current) => new Map(current).set(directory, lease.watch));
        onCleanup(() => {
          lease.release();
          setWatches((current) => {
            const next = new Map(current);
            next.delete(directory);
            return next;
          });
        });
      },
    );

    const openAt = (session: MountedSession, section?: SectionID) => {
      if (section) setRequest({ section, at: Date.now() });
      ctx.layout.open(key, session, { tab: "select" });
    };

    const tab: PanelTab = { id: TAB, title: TITLE, closable: "compact" };
    ctx.add(Panel, {
      id: TAB,
      region: "side",
      mobile: { title: TITLE, order: 60, kind: "menu", icon: "status" },
      list: (input) => (input.open.includes(TAB) ? [tab] : []),
      render: (props) => (
        <WorkflowPanel
          ctx={ctx}
          client={client}
          session={props.session}
          request={request}
        />
      ),
    });

    ctx.add(ComposerPill, {
      id: "workflow",
      show: (input) => {
        const watch = watches().get(input.session.directory);
        if (!watch) return undefined;
        const lines = overview(views(watch, now()));
        if (lines.length === 0) return undefined;
        const tone = M.worst(lines.map((line) => line.summary.tone));
        return {
          label: lines
            .map(({ section, summary }) =>
              section === "vcs"
                ? summary.text.slice(0, 28)
                : `${TITLES[section]} ${M.glyph[summary.tone]}`,
            )
            .join(" · "),
          icon: toneIcon[tone],
          tone: pillTone[tone],
          title: TITLE,
          rows: lines.map(({ section, summary }) => ({
            id: section,
            label: summary.text,
            detail: TITLES[section],
            icon: toneIcon[summary.tone],
            tone: pillTone[summary.tone],
            run: () => openAt(input.session, section),
          })),
        };
      },
    });

    ctx.add(
      Command,
      (): Command => ({
        id: TAB,
        title: "Workflow status",
        description:
          "Version control, CI, background jobs, luvus tasks, and the NixOS switch",
        group: TITLE,
        section: "session",
        slash: { name: "workflow" },
        enabled: !!ctx.sessions.current(),
        run: () => {
          const session = ctx.sessions.current();
          if (session) ctx.layout.toggle(key, session);
        },
      }),
    );

    ctx.add(MenuItem, (): MenuItem => {
      const session = ctx.sessions.current();
      return {
        menu: "session.panel",
        id: TAB,
        title: TITLE,
        icon: "status",
        keybind: `${ctx.id}.${TAB}`,
        opened: !!session && ctx.layout.state(key, session) !== "closed",
        run: () => {
          if (session) openAt(session);
        },
      };
    });

    return () => client.dispose();
  }
}
