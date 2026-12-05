// What the workflow views show, from a directory's snapshot: each section's
// summary line and rows, which sections there are, and which deserve a line
// outside the panel. The TUI (../tui.tsx) and the desktop app
// (../desktop/gui.tsx) draw the same views; like model.ts, nothing here
// imports OpenCode or a UI toolkit, so views.test.ts runs it under plain
// `bun test`.
import * as M from "./model";
import type { Section, SectionID, Snapshot } from "./rpc";

export type { SectionID } from "./rpc";

export const SECTIONS: readonly SectionID[] = [
  "vcs",
  "ci",
  "jobs",
  "tasks",
  "deploy",
];

export const TITLES: Readonly<Record<SectionID, string>> = {
  vcs: "VCS",
  ci: "CI",
  jobs: "Jobs",
  tasks: "Tasks",
  deploy: "Deploy",
};

export interface View {
  readonly summary?: M.Summary;
  readonly rows: readonly M.Row[];
  /** Nothing to show here, such as Tasks without luvus or Deploy off NixOS. */
  readonly hidden: boolean;
  readonly updated?: number;
  /** What can be done to the section's subject as a whole, such as adding a task to the board. */
  readonly actions?: readonly M.RowAction[];
}

export type Views = Readonly<Record<SectionID, View>>;

function rowsOf<T>(
  section: Section<T> | undefined,
  rows: (data: T) => readonly M.Row[],
  empty: string,
): M.Row[] {
  if (
    section === undefined ||
    (section.data === undefined &&
      section.error === undefined &&
      section.loading)
  )
    return [{ key: "loading", tone: "idle", label: "loading…" }];
  const out: M.Row[] = [];
  if (section.error)
    out.push({
      key: "error",
      tone: "error",
      label: section.error,
      copy: section.error,
    });
  if (section.data !== undefined) out.push(...rows(section.data));
  if (out.length === 0) out.push({ key: "empty", tone: "idle", label: empty });
  return out;
}

function summaryOf<T>(
  section: Section<T> | undefined,
  summarize: (data: T) => M.Summary,
): M.Summary | undefined {
  if (section === undefined) return undefined;
  if (section.data === undefined) {
    if (section.error) return { tone: "error", text: section.error };
    return section.loading ? { tone: "idle", text: "loading…" } : undefined;
  }
  const summary = summarize(section.data);
  // Data that could not refresh is still shown, flagged.
  return section.error
    ? { tone: M.worst([summary.tone, "warn"]), text: summary.text }
    : summary;
}

/** A section whose state has not arrived: loading, or why it cannot. */
function missing<T>(error: string | undefined): Section<T> {
  return error === undefined ? { loading: true } : { loading: false, error };
}

/** Shown and empty when nothing reports, such as Tasks without luvus. */
function silent<T>(section: Section<T>): boolean {
  return (
    !section.loading &&
    section.data === undefined &&
    section.error === undefined
  );
}

/**
 * Every section's view of a directory. `snapshot` is the server part's latest
 * answer and `error` why the last request for it failed; `extra` holds jobs
 * the front end knows itself, such as OpenCode's own shells.
 */
export function buildViews(
  snapshot: Snapshot | undefined,
  error: string | undefined,
  extra: readonly M.Job[],
  now: number,
): Views {
  // Without a snapshot, the server part could not be asked: say so once.
  const unreachable = snapshot === undefined && error !== undefined;
  const repo = snapshot?.repo;
  const host = snapshot?.host;
  const vcsState = repo?.vcs ?? missing<M.VcsData>(error);
  // A failed request flags the data it could not refresh.
  const vcs =
    snapshot !== undefined && error !== undefined && !vcsState.error
      ? { ...vcsState, error }
      : vcsState;
  const ci = repo?.ci ?? missing<M.CiView>(undefined);
  const tasks = repo?.tasks ?? missing<M.TaskView>(undefined);
  const deploy = host?.deploy ?? missing<M.DeployState>(undefined);
  const xs = host?.jobs ?? missing<readonly M.Job[]>(undefined);
  const claude = host?.claude ?? missing<readonly M.Job[]>(undefined);
  const waiting =
    !unreachable && xs.loading && claude.loading && extra.length === 0;
  const jobs: Section<readonly M.Job[]> = {
    data: waiting
      ? undefined
      : [...(xs.data ?? []), ...(claude.data ?? []), ...extra],
    // OpenCode's own shells still show while the server part cannot be asked.
    error: xs.error ?? (unreachable ? error : undefined),
    loading: waiting,
    updated: Math.max(xs.updated ?? 0, claude.updated ?? 0) || undefined,
  };
  return {
    vcs: {
      summary: summaryOf(vcs, M.summarizeVcs),
      rows: rowsOf(vcs, M.vcsRows, "no repository"),
      hidden: false,
      updated: vcs.updated,
    },
    ci: {
      summary: summaryOf(ci, (data) =>
        data.checks.length > 0
          ? M.summarizeChecks(data.checks)
          : { tone: "idle", text: data.target },
      ),
      rows: rowsOf(ci, (data) => M.ciRows(data, now), "no CI"),
      hidden: unreachable,
      updated: ci.updated,
    },
    jobs: {
      summary: summaryOf(jobs, (data) => M.summarizeJobs(data, now)),
      rows: rowsOf(
        jobs,
        (data) => M.jobRows(data, now),
        "no background jobs in the last 30 minutes",
      ),
      hidden: false,
      updated: jobs.updated,
    },
    tasks: {
      summary: summaryOf(tasks, M.summarizeTasks),
      rows: rowsOf(
        tasks,
        (data) => M.taskRows(data, now),
        "no open luvus tasks for this repository",
      ),
      hidden: unreachable || silent(tasks),
      updated: tasks.updated,
      actions: tasks.data ? M.projectActions(tasks.data) : [],
    },
    deploy: {
      summary: summaryOf(deploy, (data) => M.summarizeDeploy(data, now)),
      rows: rowsOf(
        deploy,
        (data) => M.deployRows(data, now),
        "no switches recorded",
      ),
      hidden: unreachable || silent(deploy),
      updated: deploy.updated,
    },
  };
}

/** The sections worth a line outside the panel: always VCS and CI, the rest when they need attention or report. */
export function overview(
  views: Views,
): { readonly section: SectionID; readonly summary: M.Summary }[] {
  return SECTIONS.flatMap((section) => {
    const view = views[section];
    if (view.hidden || !view.summary) return [];
    if (view.summary.tone === "idle" && section !== "vcs" && section !== "ci")
      return [];
    return [{ section, summary: view.summary }];
  });
}

/** The sections a view lists. */
export function visibleSections(views: Views): SectionID[] {
  return SECTIONS.filter((id) => !views[id].hidden);
}
