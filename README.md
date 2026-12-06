<img src="assets/icon.svg" width="64" height="64" alt="">

# jj-graph

A touch-first web UI for [Jujutsu](https://jj-vcs.dev) built around the
revision graph. Drag changes, edges and bookmarks around the DAG to try
operations as a dry run, then commit to the result with one button.

<img src="assets/screenshot.png" width="320" alt="A dry run on a phone: two rewritten changes above the immutable trunk"> <img src="assets/history.png" width="320" alt="Looking back at an earlier operation">

## It draws jj's model, not Git's

- **Changes are cards, and the change id leads.** A change you can still
  rewrite is a card with a grip. When a dry run rewrites one, the card stays
  put under the same id and shows only the commit underneath changing
  (`a3d2→55e5`). **Evolution** lists every version a change has had, and
  **Restore this version** previews putting one change back without
  rewinding anything else.
- **Colour means state, never branch.** jj has no current branch, so nothing
  is coloured by lane. The working copy, empty changes, conflicts and
  previewed rewrites each have their own look.
- **The working copy is a change.** `@` is a card like the others, with a
  live file count. There is no staging area to show.
- **Immutable history is bedrock.** Commits you cannot rewrite collapse to
  one quiet line each on a thick spine; everything above it is yours to move.
- **Bookmarks are tags hung on changes.** They do not follow you around, and
  you drag them like any other object.
- **Conflicts do not block.** A conflicted change is a hatched card that you
  can keep moving, and the plan says how many there are without stopping you.
- **Descendants follow on their own.** Changes that jj rebased because
  something beneath them moved are marked `auto-rebased`, apart from the ones
  you touched.
- **The operation log is a timeline.** The strip under the title bar is every
  state the repository has been in. Tap a dot to look at the graph as it was,
  and **Restore to here** to preview going back. A dry run's steps continue
  the same line past "now", because they are operations that have not
  happened yet.

## Run it

jj-graph is a Rust program built on jj's own libraries. Build it with Rust
1.97 or newer; at run time it needs `jj` 0.47.1 on `PATH`, the release its
libraries come from. With [devenv](https://devenv.sh), `devenv shell` brings
Rust, jj, git and Node and adds `serve [REPO]`, `mcp [REPO]` and `jjr-eval`;
`devenv up` serves this repository on port 7777, and `devenv test` runs every
test, the eval scenarios included.

```sh
cargo install --path crates/jj-graph
jj-graph [REPO] [--port 7777] [--host 127.0.0.1] [--verify-command CMD]
```

The web UI and these docs are compiled into the binary.

With Nix, `nix run github:schlich/jj-graph -- [REPO]` (or
`nix run . -- [REPO]` in a checkout) builds it with a matching `jj`.
`nix develop` opens a shell with Rust, jj, git and Node, and
`nix flake check` runs every test, including the eval scenarios.

To use it from a phone, bind an address the phone can reach, such as
`--host 0.0.0.0`. The printed URL then carries a token, and the API refuses
requests without it. Anyone holding that URL can rewrite the repository, so
keep it to a network you trust.

`--verify-command` is the build-and-test command that **Verify stack** runs in
each revision (for example `--verify-command 'npm test'`). Without it,
jj-graph reads `jj config get jjr.verify-command`, so a repository can carry
its own: `jj config set --repo jjr.verify-command 'npm test'`. The command
only ever comes from your configuration, never from a request.

## Gestures

| Do this | To get |
| --- | --- |
| Drag a card's grip (or its dot) onto another change | A menu: move with descendants, move alone, move the branch, insert after or before, squash into, add as a parent, duplicate |
| Drag a grip onto an edge | Insert the change between the edge's two ends |
| Drag an edge onto a change | Reparent: the edge's child swaps that parent for the drop target |
| Drag a bookmark onto a change | Move the bookmark |
| Tap a change | Its actions: new child, edit, describe, move, squash, duplicate, bookmark, diff, evolution, abandon |
| Tap an edge | Insert a new change there, or remove that parent from a merge |
| Tap a bookmark | Move or delete it |
| Tap a dot on the timeline | Look at that operation, or jump to that step of the dry run |
| Drag a card or empty space, pinch, or scroll | Pan and zoom |

Every menu entry shows the exact `jj` command it stands for. **Move…** on a
change is the same as dragging, done with taps: pick the change, then tap its
destination. The `jj ▸` button dry-runs any command you type.

With a keyboard, the status line at the bottom shows the current mode
(`NORMAL`, `PICK`, `DRAG`, `HISTORY`, `NORMALIZE` or `INPUT`) and the keys
that work in it. `[` and `]` step through the timeline, and `z` (or the
**normalize** button) opens the step-by-step normalizer described below.

## How the dry run works

Nothing you do in the graph touches the repository until you press **Apply**.

Each step runs as `jj --at-op <previous step> --no-integrate-operation <command>`.
jj performs the command for real, conflicts included, and writes an operation
that it leaves out of the operation log. Before it runs, the jjr guardrails
check the step, with the revisions it rewrites resolved by jj-lib at that point
of the plan; a blocked step explains why and what to do instead, and a
warning (an unverified bookmark, say) appears as a notice. The graph then shows the repository
as of that operation. The working copy, the Git refs of a colocated
repository, and `jj log` in your terminal all stay as they were.

- **Undo** and **redo** step back and forth through the plan.
- **Discard** forgets the plan. Its operations are left unreferenced for
  `jj util gc` to collect.
- **Apply** runs `jj op integrate` on the last step and then
  `jj workspace update-stale`, and offers to undo the whole apply.

If the repository changes while a plan is open, for example because you
edited a file, the plan is replayed on top of the new state, so applying it
never leaves divergent changes. If a step no longer applies, the plan is
marked out of date and Apply is disabled until you undo that step or discard.

Other workspaces and agents keep working while you apply. Apply reads the
plan's *cone*: the commits it rewrites or abandons, their parents and
children, the parents of the commits it makes, `trunk()`, and the bookmarks
on any of them or that it moves. An operation that landed meanwhile and left
the cone alone, such as another workspace's snapshot, is simply merged with
the plan by `jj op integrate`. One that touched the cone makes the plan
replay on top of it first. One that raced the integration itself and made
the merge come out differently (a change gone divergent, someone's new
commit rebased by the plan) has the plan taken back out at once, keeping
that operation's work.

Undo of an apply never rewinds anyone else: jj-graph restores the operation
the apply was merged onto as a new operation on top of the apply, and
integrates that, so jj merges it with everything since. Work made since on
top of what the apply rewrote follows it back; other workspaces' work stays
as it is. (A plain `jj op restore` would rewind every workspace, and
reverting the apply's operations one by one with `jj op revert` can leave a
change divergent when someone else rewrote it too.) A full `jj op restore`
is still there for when a rewind of everything is really meant, and with
more than one workspace it asks for that to be said explicitly.

jj-graph reads the repository in-process with jj-lib, at any operation,
including the ones a plan leaves out of the operation log. It loads your
configuration the way `jj` does (user, repository and workspace layers,
conditional scopes, revset aliases), so `trunk()` and `immutable_heads()` mean
exactly what they mean to `jj`. Everything it writes (snapshots, dry-run
steps, `op integrate`, `op restore`, `jj fix`, `jj run`) goes through the `jj`
command itself, so command semantics, working-copy updates and Git
import/export are exactly jj's.

## Normalize a repository step by step

A graph that has grown messy (copies of a change gone divergent, stray empty
changes, a megamerge with edits in it, a change that tangles three areas,
arms on an old trunk) is cleaned up in seven stages, one at a time. Each
stage proposes what it would do, runs that on detached operations to show
the result, and writes nothing until you apply it. Stopping after any stage
leaves a valid repository, and every later stage keeps what an earlier one
locked in.

| Stage | Locks in |
| --- | --- |
| 0 Preflight & fences | `trunk()` and `immutable_heads()` resolve; other live workspaces are fenced; nothing in scope is unsnapshotted |
| 1 Hygiene & convergence | No divergent change, no copy of work that already landed, no accidental empty change |
| 2 Special-node hygiene | Megamerges are empty, unbookmarked and not `@`; no redundant merge parents or stray fixups |
| 3 Targeted decomposition | Every change is cohesive and single-intent, free of debug code and secrets, with its tree kept |
| 4 Exact DAG normal form | A minimal, conflict-free, intent-ordered DAG on a fresh `trunk()`, parallel arms kept |
| 5 Verification & fixups | Every layer is formatted and green |
| 6 Polish & publish plan | Every change is described; the graph reads clean and publish-ready |

Three parts share the work, and none links another:

- **jjr plans** (`jjr::normalize`). A stage's proposal is a pure function of
  the graph, the facts jj-graph read for that stage, and the decisions made
  so far: its actions (jj commands, a snapshot of an included workspace, a
  jj-shape split), the questions only a person can settle, and what it
  refuses. It never touches a repository, so it is tested on generated
  graphs as well as examples.
- **jj-shape solves** stage 4 and the precise splits of stage 3. `jj-shape
  analyze` reads what each change requires of the others from the code and
  computes the unique normal form; `jj-shape split` runs one split on a
  detached operation. jj-graph runs it as a program and reads its JSON
  (`jj-shape.analysis/1`, read by `jjr::shape`), found through `jj config
  get jjr.shape-command`, then `$JJ_GRAPH_SHAPE`, then `PATH`; the flake's
  `jj-graph` carries it on Linux, and `jjr.shape-command = "none"` turns it
  off. Without it, stage 4 runs on jjr's reading of the graph alone and
  asks wherever jj-shape would have known.
- **jj-graph runs** each stage the way it applies a dry run: every action is
  a step on a detached chain of operations, checked by the jjr guardrails;
  the result is checked (each change keeps its own diff, moved changes have
  the planned parents, no new conflicts, working copies keep their trees,
  fenced changes are untouched); and the chain is integrated with the cone
  checks above. Going back and aborting take stages out by the same relative
  restore that undoes an apply, so nobody else's work is rewound.

What every stage keeps to:

- Another workspace is fenced by default: its working copy and the changes
  below it are read-only anchors no stage rewrites. Including it runs
  `jj util snapshot` in it first, so no unsnapshotted edit is lost. A
  workspace whose directory is gone stays fenced unless you forget it.
- A question is a real ambiguity, and only a person answers it: fencing or
  including a workspace, splitting a change, dropping work that only looks
  landed, a structural change that needs the behavioral change below it
  (never relabelled behind your back). Some questions carry a safe default
  that stands until someone decides otherwise.
- A change is split only where a defect was confirmed, and always by moving
  parts into new changes below it (`jj squash --from v --insert-before v`),
  so it keeps its id, its tests and an area of its own.
- Merges stay merges. A megamerge keeps its arms; a merge with a
  description and edits of its own is a change that needs both arms, not a
  megamerge.
- No stage undoes another: stage 3 only splits off precursors (and folds a
  tests-only change into its behavior when asked), stage 4 only rebases, and
  no later stage squashes.
- Nothing is pushed: stage 6 says what is ready to publish, and your forge
  tool does it.
- Normalizing a normalized repository changes nothing.

A session is saved in the repository
(`.jj/repo/jj-graph/normalize/<workspace>.json`), so the web UI, an agent's
tools and a later process all step through the same one, with its
decisions. Started with auto-safe, it applies every stage that needs no
decision and previews clean, and stops at the first that needs a person.

In the web UI, `z` or **normalize** opens the panel in `NORMALIZE` mode: the
seven stages, the current one's questions (`1`–`9` answer the open one),
its actions and preview, and `a` apply, `s` skip, `b` back, `p` preview
again, `X` twice to abort; `Esc` closes it and the session stays. An agent
steps through the same session with the `normalize_*` tools below.

The protocol is specified in Quint, in `crates/jj-shape/spec`:
`Normalize.qnt` (the normal form), `Apply.qnt` (integrating beside other
workspaces' operations, and undoing), and `Session.qnt` (the session's
stages, decisions, skip, back and abort, and its fences).

## Limits

- Commands with effects outside the repository (`git push`, `git fetch`) and
  interactive ones (`squash -i`, `resolve`, `split` without paths) cannot be
  dry-run and are refused. `split` with paths, `fix`, and `converge` (always
  with `--no-interactive`) can.
- `--ignore-immutable` is refused: a dry run never force-rewrites
  `immutable()` history.
- The graph draws at most 400 revisions of the revset, and the timeline the
  newest 14 operations.
- A typed command that names a change created earlier in the same plan by a
  shortened id may fail to replay after the repository changes. Commands
  built by dragging use full ids and do not have this problem.

## Use it from an agent

### OpenCode

The OpenCode 2 plugin in `.opencode/plugins/jj-graph` gives the agent the
tools below and shows you what it is doing with them. In every directory
inside a jj repository it runs one `jj-graph mcp` process, registers its
tools as native OpenCode tools (`jj-graph_dry_run`, ...), and publishes the
graph that process sees, jjr's reading of it and the agent's dry-run plan
to OpenCode's front ends:

- **TUI**: a *jj graph* section in the session sidebar (the working copy,
  the stack, the plan, jjr's verdict) and an item in the home footer.
  `ctrl+x j` (`<leader>j`) or `/jj-graph` opens the jj graph panel beside
  the session: the graph with `jj log`'s lanes, the plan step by step with
  each step's output, jjr's diagnostics with their fixes, and the operation
  log. Its bottom line names the mode (`NORMAL`, `DETAIL`, or `PROMPT`
  while it is unfocused) and every key that works in it: `j`/`k` move,
  `h`/`l` or `1`–`5` switch section, `⏎` shows details, `y` copies the
  change id, step, fix or operation, `r` re-reads, `f` goes full screen,
  `esc` goes back or closes.
- **Desktop app**: the same sections in a *jj graph* tab of the session's
  side region (`mod+shift+j`, `/jj-graph`, or the region's **+** menu), with
  the same keys and the same mode line, and a graph you can act on (below).
  Its fifth section, *CI* (`5`), reads the repository as features and
  shows each one's jj objects (further below); the TUI lists the same
  features as rows.

The views follow the repository live: after every jj-graph tool call, after
any other tool (an edit, a shell), and whenever jj records an operation,
the jj you run in a terminal included.

#### The workflow views

The plugin also carries the workflow views (`workflow/`, formerly the
dotfiles' workflow-status plugin), which work in any directory, a Git
repository or none included. Their sections are *VCS* (JJ or Git), *CI*
(GitHub Actions, nixbot and commit statuses on the pushed commit, and its
pull requests), *Jobs* (`job-log` and ci jobs on cross.stream, Claude Code's
background tasks, OpenCode's shells), *Tasks* (luvus) and *Deploy* (the
host's staged NixOS switch). In the TUI they have their own sidebar section,
home-footer item and panel (`<leader>o`, `/workflow`); in the desktop app, a
*Workflow* tab in the side region (`/workflow`, or the **+** menu) and a
composer pill. A red CI run raises a toast and, unfocused, a notification.

The CI section lists the commit the checks are for and its pull requests,
then the checks under one heading per reporter (nixbot's gate, GitHub
Actions, commit statuses), each heading counting its checks by state and
the group with the worst check first. Failed, running and warning checks get
a row each; a group's passed and skipped checks fold into one row, whose
details list them.

The Tasks section is the repository's luvus board: its open tasks (with the
agent working on each), then its worktrees, its tasks' path leases, and the
agents working in it. Each row can be acted on: `a` in the TUI panel opens
its action menu, and an expanded row in the desktop app has a button for
each. `A` in the TUI, or the toolbar under the desktop app's tabs, acts on
the board itself.

| Object | Actions |
| --- | --- |
| Board | new task (title, prompt, paths, dependencies, gate), start the next ready task (agent, mode), new worktree, open Mission Control |
| Task | **deliver** (`luvus-ship --task ID` in its worktree: gate, then merge into `luvus/integration`), **deliver to main** (adds `--deliver`), done, merge, start (agent, mode, branch), add a note, change its prompt, lease paths, open its worktree in luvus, retry, release, delete |
| Worktree | open it in luvus, remove, force remove |
| Lease | release |
| Agent | prompt it, read its recent output, interrupt it (Esc) |

Each action is offered only where it applies: delivery only where
`luvus-ship` is installed and the task has a worktree, the others only in
the statuses luvus accepts them in, and never removal of the main checkout
or luvus's own `__integration` worktree. An action that needs answers asks
for each in turn, and delivering to main, deleting and removing ask for
confirmation. The server checks the request against the board as it is now
before it runs anything, and passes each answer as its own argument, never
through a shell. Reading an agent's output shows it at once; any other
action runs in the background, one per object, with its output under
`~/.local/state/jj-graph/task-actions/`; the row shows it running, and a
toast says how it ended.

#### The graph in the desktop app

The desktop app draws the graph rather than typing it. Revisions come in
`jj log`'s order, the working copy's branch first and each branch in one
run, so lanes stay put and lines cross as little as the graph allows.
Shape says what a revision is and colour says what state it is in, in the
app's own theme, light or dark:

| Mark | Is |
| --- | --- |
| Green ring around a dot | The working copy (`@`) |
| Dot, hollow when empty | A change you can rewrite; its row has two lines, the title and then the change id (shortest prefix bold) with the commit, files and age |
| Small diamond on a thick spine | Immutable history, one quiet line per commit |
| Red disc with a cross | A conflicted change; it blocks nothing |
| Two offset dots | A divergent change, with `??` after its id |
| Orange ring, dashed when it only moved | What the dry run rewrote, made, or auto-rebased; the row shows its commit changing (`a3d2→55e5`) |

Bookmarks are tags hung on their changes, a dotted trail is ancestry the
revset leaves out, and the selected change's own edges light up.

Every basic jj operation on a change is a key, an entry in the change's menu
(its `⋯` button, a right-click, or `space` for a searchable list), or a drag
of one change onto another. Each one is one more step of the dry-run plan,
the same plan the agent's `dry_run` calls build, so either of you can undo,
apply or discard the other's steps; nothing reaches the repository until
**Apply**, which offers to undo itself.

| Key | Does |
| --- | --- |
| `n`, `i`, `I` | New change on top, inserted after, or inserted before (`jj new`, `-A`, `-B`) |
| `N`, `c` | New merge with another change, duplicate |
| `e`, `d` | Edit (make it the working copy), describe |
| `s`, `S` | Squash into its parent, or into a change you pick |
| `p` | Split by files: the files you tick become a change of their own |
| `m`, or drag | Move: then pick the destination, and how (`rebase -s`, `-r`, `-b`, insert after or before, squash into, add as a parent, duplicate onto) |
| `a` | Abandon; *Discard its changes* (`jj restore --changes-in`) is in the menu |
| `b` | Set a bookmark here; the menu also moves, renames and deletes the change's bookmarks, and stops a merge merging one of its parents |
| `v`, `E` | The diff, and the change's evolution with a way back to any version |
| `u`, `U`, `A`, `X` | Undo and redo plan steps, apply, discard (with a confirmation) |
| `[`, `o`, `R` | Look at the graph an operation ago, or as the selected operation left it; preview restoring the repository there |
| `:`, `/`, `@` | Dry-run any jj command, draw another revset, select the working copy |

An operation that needs a second change (a move, a squash into another
change, a merge, a bookmark move) switches the mode line to `PICK`: `j`/`k`
or the pointer choose the destination, `⏎` or a click takes it, `esc`
cancels. Looking back is `HISTORY`, where the past can be read and restored
to, not changed. The hint line names only what the selected change allows.

#### The CI section in the desktop app

The *CI* section of the *jj graph* tab answers "how far is each piece of work from shipping?" from
the graph alone. jj has no branch to be on, so a **feature** is read off the
graph: a line of changes above immutable history that ends at a bookmark or
at a head. A bookmark below a head is a layer of its own, as in a stack of
topics, and so is a change two lines of work share. An empty, undescribed
working copy on top of a feature belongs to it; one on immutable history is
no feature yet.

Each feature is a card with its pipeline, and the selected card opens to
list the jj objects behind it:

| Step | Done when | Read from |
| --- | --- | --- |
| described | Every change has a description | The changes |
| conflict-free | No change is conflicted or divergent, no bookmark conflicted | The changes and bookmarks |
| verified | The verify command passed every change (`✖` when one is red, `–` when it has not run) | `verify_stack`'s verdicts |
| bookmarked | A bookmark is on the feature's tip | The bookmarks |
| pushed | A remote has that bookmark on the same commit | The remote bookmarks |

| Objects | Shows |
| --- | --- |
| Base | What it stands on: the immutable commit and its bookmarks, *behind trunk* when immutable history has moved past it, or the feature it is stacked on |
| Changes | Each change, newest first, with its ids, state, verdict, files and age |
| Bookmarks | Each bookmark and where every remote has it: on the same commit, on an earlier change, or nowhere it can see (never pushed, or moved since the last push); remote bookmarks with no local one are listed apart |
| Workspaces, Tags | The workspaces checked out in it, and its tags |
| jjr | The diagnostics about its changes |

The feature's stage is its first unfinished step (`draft`, `ready`,
`bookmarked`, `pushed`), or `blocked` when a step failed. The section
only reads, with the panel's usual keys: `j`/`k` move between features, `⏎`
opens the feature as text, and `y` copies a revset for its changes. A
change's title, or *Show in the graph*, selects that change in the Graph
section, where every operation is. It reads its own revset
(`present(@) | ancestors(immutable_heads().., 2) | present(trunk())`)
whatever the Graph section draws, and previews the dry-run plan while one
is open. `features.ts` is the model; the section is one more of
`view.machine.ts`'s.

Both front ends run the same two [XState](https://stately.ai/docs/xstate)
statecharts (XState 6, a beta). `source.machine.ts` reads a directory through
the RPC: one read at a time, a change during a read means one more read after
it, and jj-graph saying it cannot read the repository drops the read in
flight. `view.machine.ts` holds the panel's focus, mode, section and
selection, and in the desktop app which operation may run on which change;
each mode state declares its name and keys in `meta`, so the mode line and
the hint line list exactly the keys the machine would take, and the
selection follows a change rather than a row position. Paste either file into
[Stately](https://stately.ai) to see and simulate its statechart. Outside a jj repository the plugin
shows only the workflow views, so it is safe to install for every project. OpenCode loads it
by itself in this checkout. Others reach the same state and plan through the
`jj-graph` RPC (`rpc.ts`): `state` (now, or `at` an earlier operation) and a
`changed` event, `run` to add a step, `plan` to undo, redo, discard or apply,
`undoApply` to undo an apply without rewinding anything else, and `show`
and `evolog` to read a revision.

Elsewhere, install it globally by linking the directory into
`~/.config/opencode/plugins/jj-graph`, or list it in `opencode.json`. The
desktop app loads a plugin's desktop part only from the global
`~/.config/opencode/opencode.json`. The flake's `opencode-plugin` package
is the plugin with the desktop part built and this flake's `jj-graph` baked
in, so it needs nothing on PATH:

```sh
nix build github:schlich/jj-graph#opencode-plugin -o ~/.config/opencode/plugins/jj-graph
```

The workflow views run `git`, `jj`, `gh`, `xs`, `luvus`, `luvus-ship`,
`xdg-open` and `wl-copy` from PATH. `opencode-plugin.withWorkflowTools { git = "/nix/store/…/bin/git"; … }`
names any of them by path instead, and `switchRepository = "owner/repo"`
links the Deploy section's generations to their commits.

Used from a checkout instead, install the plugin's one runtime dependency
with `npm ci` in `.opencode/plugins/jj-graph/` (only XState belongs there:
OpenCode supplies Solid and its own SDK), build the desktop part with
`npm ci && npm run build` in `opencode-gui/`, and note that the plugin runs
`jj-graph` from PATH. Make sure that is this program (another project ships
a `jj-graph` without an `mcp` command), or name the binary with the
`command` option:

```json
{
  "plugins": [
    {
      "package": "/absolute/path/to/jj-graph/.opencode/plugins/jj-graph",
      "options": { "command": "/absolute/path/to/jj-graph", "verifyCommand": "cargo test" }
    }
  ]
}
```

| Option | Default | Does |
| --- | --- | --- |
| `command` | `jj-graph` (the Nix package: its own store path) | The jj-graph executable |
| `verifyCommand` | none | Passed as `--verify-command`, which `verify_stack` runs in each revision |
| `codemode` | OpenCode's default (`true`) | Expose the tools through Code Mode |

The tools ask the same permissions as an MCP server's would
(`jj-graph_dry_run`, ...), so existing permission rules still apply. When
your configuration already has an `mcp.servers.jj-graph` entry, that server
keeps the tools; the views then show the repository but not the agent's
plan, which lives in that server's process.

### Other MCP clients

`jj-graph mcp` serves the same engine to an AI agent over the
[Model Context Protocol](https://modelcontextprotocol.io), on stdin and
stdout. The agent previews jj commands with `dry_run`, reads the graph each
step leaves, and makes the plan real with `apply_plan`, which returns the
operations `undo_apply` takes to undo it without touching anyone else's
work. The agent's plan is its own: a web UI open on the same repository
keeps a separate one.

```sh
jj-graph mcp [REPO] [--verify-command CMD]
```

`REPO` defaults to the directory the client starts the server in. To add it
to Claude Code for every repository:

```sh
claude mcp add --scope user jj-graph -- jj-graph mcp
```

or for one project, in its `.mcp.json`:

```json
{ "mcpServers": { "jj-graph": { "command": "jj-graph", "args": ["mcp"] } } }
```

| Tool | Does |
| --- | --- |
| `graph` | One line per revision (change id, commit id, title, bookmarks, state, parents), then the jjr diagnostics |
| `dry_run` | Adds one jj command to the plan once the guardrails pass it |
| `plan_undo`, `plan_redo`, `plan_discard` | Step through the plan, or drop it |
| `apply_plan`, `undo_apply` | Make the plan real beside other workspaces, and undo just that |
| `restore_operation` | Rewind every workspace to an operation (`jj op restore`); refused with several workspaces unless `allWorkspaces` |
| `op_log`, `show`, `evolog` | The operation log, a revision's files or diff, a change's earlier versions |
| `diagnose`, `preflight`, `guard` | The jjr reading of the graph, the pre-flight facts, and a guardrail check for pushes, Git commands, bookmarks and workspaces |
| `verify_stack`, `publish_plan` | Run the verify command in each revision, then see which layers can be published |
| `triage`, `assess_dependency`, `suggest_name` | Jev change triage, the stack-or-parallelize gate, and a title with a bookmark slug |
| `recipe` | A jjr pattern's steps, each with the arguments to pass to `dry_run` |
| `normalize_start`, `normalize_status`, `normalize_preview` | Start a step-by-step normalization (`scope`, `autoSafe`), and read its current stage, without or with the stage run on detached operations |
| `normalize_decide`, `normalize_apply`, `normalize_skip` | Answer a stage's question (`key`, `choice`), apply the stage, or defer it |
| `normalize_back`, `normalize_abort` | Take the last stage back out, or every stage, keeping everyone else's work |

The normalizer's questions are the person's to answer: the server's
instructions tell the agent to ask rather than choose.

The graph shows 12-character change ids, and `dry_run` expands them to full
ids, so the agent's plans replay cleanly after the repository changes
underneath them.

## jjr framework

`jj-graph` ships with **jjr** (the `jjr` crate in `crates/jjr`), a framework
layer integrated directly with the dry-run engine. It reasons over the graph
jj-graph reads, so it does not depend on jj-lib itself:

- **Identity–state types (`jjr::types`)**: validated separation between
  `ChangeId` (reverse-hex `k–z`), `CommitId` (hex `0–9a–f`), `OpId`, and
  `BookmarkName`.
- **Command model (`jjr::commands`)**: which revisions each jj command
  rewrites, only reads, or points a bookmark at (`jj new X` reads `X`,
  `jj new -B X` rewrites it, `jj squash` rewrites `@` and `@-`), so guardrails
  check what a command really does.
- **Guardrail pipeline (`jjr::guardrails`)**: eight rules that gate every
  dry-run step, bookmark, push, Git command, and workspace creation:
  Pre-flight (`trunk()` and `immutable_heads()` must resolve), Immutable
  Bedrock (never `immutable()` or `::trunk()`, never `--ignore-immutable`),
  Divergence Guard, Megamerge Fence, Publishing Gate (conflict-free,
  non-empty, formatted, green; bookmarks included), Colocated Single-Writer
  (git is read-only), Workspace Discipline, and Change-ID Addressing.
- **Graph model and diagnostics (`jjr::graph`)**: the canonical DAG shape
  of your work (single change, shallow stack, parallel arms, megamerge, resting)
  with its publishing rule, and diagnostics with dry-runnable fixes for
  structural-above-behavioral order, activation switches that are not on top or
  not tiny, edited megamerges, redundant merge parents, interior merges,
  overlapping parallel arms, uneven arm bases, undescribed changes, absorbable
  fixups, clean conflict resolution, behavior without tests, arms based on an
  old trunk, deep stacks, divergence, and Git features jj does not support
  (submodules, LFS, `.gitattributes`, hooks).
- **Verification and publishing (`jj-graph`, `jjr::runner`)**: **Verify
  stack** runs `jj fix` and the verify command (`jj run --ignore-changes`) in
  every mutable revision as operations it never keeps; the Publishing Gate
  reads those results, and **Plan publishing** marks which bottom layers of a
  stack can be published now for the configured forge (`jjr.forge`: Gerrit,
  GitHub bookmarks, jj-stack, jj-spr).
- **TypeSafe Jev System-One decisions (`jjr::jev`)**: wire-compatible
  `POST /v1/systemone` client (`choice`, `score`, `noul`) with calibrated
  offline fallback. Powers single-pass change triage, the Two-Part Dependency
  Gate (pausing for human confirmation in the ambiguous probability band),
  scratchpad/blast-radius risk advisories, dual time-axis recovery routing, and
  ambiguous `jj absorb` hunk routing. Set `TYPESAFE_API_KEY` to enable live
  Jev inference.
- **Light LLM narrator (`jjr::narrator`)**: System-Two prose layer strictly
  for naming changes, bookmark slugs, and two-sentence diagnostic summaries
  (set `JJR_LLM_API_KEY` or `OPENAI_API_KEY`, with deterministic fallback).
- **Step-by-step normalization (`jjr::normalize`, `jjr::shape`)**: the
  seven stages' planners, the session (stages, decisions, checkpoints for
  `back` and `abort`, fences), and the reader of jj-shape's analysis,
  described [above](#normalize-a-repository-step-by-step).
- **SDLC patterns & portable UI (`jjr::patterns`, `jjr::ui`)**: dry-run
  recipes (squash and edit workflows, *Tidy First?*, characterization tests,
  TDD red-test verification, Branch by Abstraction, expand & contract,
  isolated activation, local megamerges and `jj absorb`, shared-primitive
  extraction, clean conflict resolution, stack validation, agent workspaces,
  post-merge convergence), the six-phase SDLC lifecycle, and render-agnostic
  ViewModels that port 1:1 to TUI (`jjr::ui::tui`) or GUI
  (`jjr::ui::gui`).

Open `/docs` while `jj-graph` is running (or open `docs/index.html` directly)
for the interactive reference documentation.

## jj-shape

`crates/jj-shape` keeps a stack's change graph a mirror of the code's
dependency graph: `jj-shape check` reports what is out of place, and
`plan` and `normalize` compute the unique normal form of `trunk()..@` and
rebase to it as one verified jj operation. It is also the exact solver
behind stage 4 of the step-by-step normalizer, which reads it through
`jj-shape analyze` and `jj-shape split`, and its standalone `normalize`
integrates its result with the same cone checks as jj-graph's apply. jjr's
diagnostics and jj-shape agree on one normal form: a merge jj-shape makes
because a change needs both arms is no megamerge to jjr, a megamerge keeps
its arms as an anchor does in jj-shape, and jjr leaves the order of a
structural and a behavioral change to the code's requirements whenever
jj-shape can read them. Its behaviour is
specified in Quint and tested with Hegel properties. It has its own lockfile
and Nix build, and runs on Linux; `nix run .#jj-shape` runs it, and
[its README](crates/jj-shape/README.md) covers the model, the commands,
and the limits.

## Develop

```sh
cargo test --workspace                # jjr, the engine, and the 16 eval scenarios
cargo test -p jj-graph --test evals   # just the eval scenarios (evals/scenarios.json)
node --test                           # the web UI's layout tests
(cd .opencode/plugins/jj-graph && bun test)  # the OpenCode plugin's model and statecharts
(cd crates/jj-shape && cargo test)    # jj-shape, with its Quint conformance tests
(cd crates/jj-shape && quint test --main=NormalizeExamples spec/Normalize.qnt)
```

The engine tests and eval scenarios build throwaway repositories with `jj`
(and `git` for the convergence scenario's remote) and cover the dry-run plan,
replay, apply beside other workspaces, undo, history, evolution, the command
model, pre-flight, jjr guardrails, verification, layered publishing,
TypeSafe Jev workflows, portable UI ViewModels, and the normalizer from a
messy repository to a normalized one (`tests/normalize.rs`). The
normalizer's tests find jj-shape through `$JJ_GRAPH_SHAPE` or `PATH` and
skip the one that needs it when neither has it. jjr's planners have Hegel
property tests (`crates/jjr/tests/normalize.rs`), and
`crates/jj-shape/default.nix` runs every Quint model's tests, simulations
and TLC checks.

Dependencies build unoptimized and without debug info: optimized, a single
`rustc` process for jj-lib or jj-cli took over 4 GiB. On a machine with little
memory, cap parallel jobs too: `CARGO_BUILD_JOBS=2 cargo test --workspace`.

