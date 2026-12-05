import { describe, expect, test } from "bun:test";
import * as L from "./luvus";

const task = (status: string, worktree?: string, extra: Partial<L.Task> = {}): L.Task => ({
  id: "t7",
  title: "seven",
  status,
  worktree,
  paths: [],
  deps: [],
  notes: [],
  outputs: [],
  ...extra,
});
const ids = (t: L.Task, ship = true) =>
  L.actionsFor({ kind: "task", task: t }, { ship }).map((action) => action.action);
const spec = (kind: L.Target["kind"], id: string) => L.actionSpec(kind, id)!;

describe("task actions", () => {
  test("a task in progress with a worktree can be delivered with luvus-ship", () => {
    const t = task("running", "/w/luvus-t7");
    expect(ids(t)).toEqual([
      "deliver",
      "deliver-main",
      "done",
      "note",
      "prompt",
      "lease",
      "open",
      "release",
    ]);
    expect(spec("task", "deliver").command({ kind: "task", task: t }, {})).toEqual({
      program: "luvusShip",
      args: ["--task", "t7"],
      cwd: "/w/luvus-t7",
    });
  });

  test("without luvus-ship or a worktree, delivery falls back to luvus's own steps", () => {
    expect(ids(task("review", "/w/luvus-t7"), false)).toEqual([
      "done",
      "note",
      "prompt",
      "lease",
      "open",
      "retry",
      "delete",
    ]);
    expect(ids(task("done"))).toEqual(["merge", "note", "delete"]);
    expect(ids(task("queued"))).toEqual(["start", "note", "prompt", "lease", "delete"]);
  });

  test("delivering to main and deleting ask first; deleting is destructive", () => {
    const actions = L.actionsFor({ kind: "task", task: task("failed", "/w/luvus-t7") }, { ship: true });
    expect(actions.filter((action) => action.confirm).map((action) => action.action)).toEqual([
      "deliver-main",
      "delete",
    ]);
    expect(actions.filter((action) => action.danger).map((action) => action.action)).toEqual(["delete"]);
    expect(actions.find((action) => action.action === "deliver-main")?.command).toBe(
      "luvus-ship --task t7 --deliver",
    );
  });

  test("an action's menu line names the answers it asks for", () => {
    const actions = L.actionsFor({ kind: "task", task: task("queued") });
    expect(actions.find((action) => action.action === "note")?.command).toBe(
      "luvus task update t7 --note <note>",
    );
    expect(actions.find((action) => action.action === "start")?.command).toBe(
      "luvus task start t7 --agent <agent> --mode <mode> --branch <branch> --no-focus",
    );
  });

  test("optional answers left empty leave their options out", () => {
    const target: L.Target = { kind: "task", task: task("queued") };
    expect(spec("task", "start").command(target, { mode: "workspace" }).args).toEqual([
      "task",
      "start",
      "t7",
      "--mode",
      "workspace",
      "--no-focus",
    ]);
    expect(spec("task", "lease").command(target, { paths: "a/** b.nix" }).args).toEqual([
      "lease",
      "acquire",
      "a/**",
      "b.nix",
      "--task",
      "t7",
    ]);
  });
});

describe("board actions", () => {
  const board: L.Target = { kind: "project", root: "/r" };

  test("a new task takes its title, prompt, paths, dependencies and gate", () => {
    expect(
      spec("project", "add").command(board, {
        title: "fix it",
        prompt: "please",
        paths: "src/** README.md",
        deps: "t1 t2",
        gate: "make check",
      }),
    ).toEqual({
      program: "luvus",
      args: [
        "task",
        "add",
        "fix it",
        "--prompt",
        "please",
        "--paths",
        "src/**",
        "README.md",
        "--dep",
        "t1",
        "--dep",
        "t2",
        "--gate",
        "make check",
      ],
      cwd: "/r",
    });
  });

  test("answers are checked before anything runs", () => {
    const add = spec("project", "add");
    expect(L.checkValues(add, {})).toContain("an answer is needed");
    expect(L.checkValues(add, { title: "--status done" })).toContain("cannot start with");
    expect(L.checkValues(add, { title: "ok", paths: "a -b" })).toContain("cannot start with");
    expect(L.checkValues(add, { title: "ok" })).toBeUndefined();
    expect(L.checkValues(spec("project", "next"), { mode: "elsewhere" })).toContain("not one of the choices");
  });

  test("the board's actions need a project to run in", () => {
    expect(L.projectActions({ tasks: [] })).toEqual([]);
    expect(L.projectActions({ tasks: [], root: "/r" }).map((action) => action.action)).toEqual([
      "add",
      "next",
      "worktree",
      "mission",
    ]);
  });
});

describe("worktrees, leases and agents", () => {
  const worktrees = L.parseWorktrees({
    result: {
      worktrees: [
        { path: "/r", main: true, branch: null },
        { path: "/w/__integration", main: false },
        { path: "/w/luvus-t7", branch: "luvus/t7", main: false, head: "abcdef0123" },
      ],
    },
  });
  const leases = L.parseLeases({
    result: { leases: [{ id: "l1", task: "t7", paths: ["a/**"], acquired: 100 }, { id: "l2", task: "t99", paths: ["b"] }] },
  });
  const agents = L.projectAgents(
    L.parseAgents({
      result: {
        agents: [
          { pane: "26", agent: "claude", status: "working", cwd: "/w/luvus-t7", branch: "luvus/t7", repo: "/r/.git" },
          { pane: "30", agent: "codex", status: "idle", repo: "/elsewhere/.git" },
        ],
      },
    }),
    "/r",
  );

  test("luvus's own worktrees and the main checkout cannot be removed", () => {
    const removable = (path: string) =>
      L.actionsFor({ kind: "worktree", worktree: worktrees.find((w) => w.path === path)! }).map((a) => a.action);
    expect(removable("/r")).toEqual(["open"]);
    expect(removable("/w/__integration")).toEqual(["open"]);
    expect(removable("/w/luvus-t7")).toEqual(["open", "remove", "force-remove"]);
  });

  test("an agent in a task's worktree is that task's worker", () => {
    expect(agents.map((agent) => agent.pane)).toEqual(["26"]);
    expect(L.taskAgent(agents, task("running", "/w/luvus-t7"))?.pane).toBe("26");
    expect(L.actionsFor({ kind: "agent", agent: agents[0] }).map((a) => a.action)).toEqual([
      "prompt",
      "read",
      "interrupt",
    ]);
  });

  test("the section lists tasks, then worktrees, this project's leases, and agents", () => {
    const view: L.TaskView = {
      tasks: [task("running", "/w/luvus-t7")],
      root: "/r",
      worktrees,
      leases,
      agents,
    };
    const rows = L.taskRows(view, 200_000);
    expect(rows.map((row) => [row.group, row.key])).toEqual([
      ["Tasks", "task:t7"],
      ["Worktrees", "worktree:/w/__integration"],
      ["Worktrees", "worktree:/w/luvus-t7"],
      ["Leases", "lease:l1"],
      ["Agents", "agent:26"],
    ]);
    expect(rows[0].detail).toBe("running · claude working");
    expect(rows[2].detail).toBe("luvus/t7 · t7 running");
  });

  test("a running action marks its row busy and offers nothing more", () => {
    const view: L.TaskView = {
      tasks: [task("running", "/w/luvus-t7")],
      ship: true,
      running: { "task:t7": { kind: "task", action: "deliver", since: 0, log: "/s/t7.log" } },
    };
    const [row] = L.taskRows(view, 65_000);
    expect(row.tone).toBe("busy");
    expect(row.detail).toStartWith("delivering for 1m");
    expect(row.actions).toEqual([]);
    expect(row.copy).toBe("/s/t7.log");
    expect(L.summarizeTasks(view).text).toStartWith("delivering t7");
  });

  test("an agent's output is the text luvus read, or what it printed", () => {
    expect(L.shownOutput(JSON.stringify({ result: { text: "hello" } }))).toBe("hello");
    expect(L.shownOutput("plain")).toBe("plain");
  });
});
