import { describe, expect, test } from "bun:test";
import type * as M from "./model";
import type { Snapshot } from "./rpc";
import { buildViews, overview, visibleSections } from "./views";

const NOW = 1_800_000_000_000;

function snapshot(overrides: Partial<Snapshot["host"]> = {}): Snapshot {
  return {
    version: "test:1",
    directory: "/repo",
    repo: {
      vcs: {
        data: { kind: "none", root: "/repo" },
        loading: false,
        updated: NOW,
      },
      ci: {
        data: { target: "no repository", checks: [], pulls: [] },
        loading: false,
      },
      // luvus is not installed: no Tasks section.
      tasks: { loading: false },
    },
    host: {
      jobs: { data: [], loading: false },
      claude: { data: [], loading: false },
      // Not a host that switches through nixos-switch-main.
      deploy: { loading: false },
      ...overrides,
    },
  };
}

const shell: M.Job = {
  id: "opencode:sh_1",
  kind: "opencode",
  label: "nix fmt",
  state: "running",
  started: NOW - 5_000,
};

describe("views", () => {
  test("before the first answer every section is loading", () => {
    const views = buildViews(undefined, undefined, [], NOW);
    expect(views.vcs.summary).toEqual({ tone: "idle", text: "loading…" });
    expect(views.ci.rows.map((row) => row.key)).toEqual(["loading"]);
    expect(visibleSections(views)).toEqual([
      "vcs",
      "ci",
      "jobs",
      "tasks",
      "deploy",
    ]);
  });

  test("an unreachable server part says why once, and hides what it cannot know", () => {
    const views = buildViews(undefined, "connection refused", [shell], NOW);
    expect(views.vcs.summary).toEqual({
      tone: "error",
      text: "connection refused",
    });
    expect(visibleSections(views)).toEqual(["vcs", "jobs"]);
    // OpenCode's own shells still show, flagged.
    expect(views.jobs.rows.map((row) => row.key)).toContain("error");
    expect(views.jobs.rows.some((row) => row.label.includes("nix fmt"))).toBe(
      true,
    );
  });

  test("silent sources leave their sections out", () => {
    const views = buildViews(snapshot(), undefined, [], NOW);
    expect(visibleSections(views)).toEqual(["vcs", "ci", "jobs"]);
  });

  test("the front end's own jobs join the server's", () => {
    const views = buildViews(
      snapshot({
        jobs: { loading: true },
        claude: { loading: true },
      }),
      undefined,
      [shell],
      NOW,
    );
    expect(views.jobs.summary).toEqual({ tone: "busy", text: "1 running" });
  });

  test("a failed refresh flags the data it could not refresh", () => {
    const views = buildViews(snapshot(), "timed out", [], NOW);
    expect(views.vcs.summary?.tone).toBe("warn");
    expect(views.vcs.rows[0]).toMatchObject({
      key: "error",
      label: "timed out",
    });
  });

  test("the overview keeps VCS and CI, and the rest only when they report", () => {
    const quiet = overview(buildViews(snapshot(), undefined, [], NOW));
    expect(quiet.map((line) => line.section)).toEqual(["vcs", "ci"]);
    const busy = overview(buildViews(snapshot(), undefined, [shell], NOW));
    expect(busy.map((line) => line.section)).toEqual(["vcs", "ci", "jobs"]);
  });
});
