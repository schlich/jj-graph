// OpenCode desktop part of the jj-graph plugin: a "jj graph" tab in the
// session's side region (panel.tsx), opened with `mod+shift+j`, `/jj-graph`,
// or the region's + menu. Its CI section (ci.tsx) shows each feature's jj
// objects. Beside it, a "Workflow" tab and a composer pill (workflow/gui.tsx)
// show version control, GitHub CI, background jobs, luvus tasks and the NixOS
// switch. Built into gui-experimental.cjs by opencode-gui/ at the repository
// root.
import { Command, MenuItem, Panel, Plugin, Style, type PanelTab } from "@opencode/plugin/gui"
import css from "./gui.css?inline"
import { GraphPanel } from "./panel"
import { setupWorkflow } from "./workflow/gui"

export default Plugin.define({
  setup(ctx) {
    ctx.add(Style, css)

    const tab: PanelTab = { id: "main", title: "jj graph", closable: "compact" } as PanelTab
    ctx.add(Panel, {
      id: "main",
      region: "side",
      list: (input) => (input.open.includes("main") ? [tab] : []),
      render: (props) => <GraphPanel ctx={ctx} session={props.session} />,
      enter: () => {
        ;(document.querySelector(".jjg") as HTMLElement | null)?.focus()
      },
    })

    const toggle = () => {
      const session = ctx.sessions.current()
      if (session) ctx.layout.toggle(`${ctx.id}:main`, session)
    }
    ctx.add(Command, {
      id: "open",
      title: "jj graph",
      description: "The jj graph and its operations, the dry-run plan, jjr's diagnostics, the operation log and each feature's CI view",
      group: "jj graph",
      section: "session",
      bind: "mod+shift+j",
      slash: { name: "jj-graph" },
      run: toggle,
    })
    ctx.add(MenuItem, () => {
      const session = ctx.sessions.current()
      const opened = !!session && ctx.layout.state(`${ctx.id}:main`, session) !== "closed"
      return {
        menu: "session.panel" as const,
        id: "open",
        title: "jj graph",
        icon: "branch" as const,
        keybind: `${ctx.id}.open`,
        ...(opened ? { opened: true } : {}),
        run: () => {
          if (session) ctx.layout.open(`${ctx.id}:main`, session)
        },
      }
    })

    return setupWorkflow(ctx)
  },
})
