// The workflow-status RPC: how the server part (../index.ts) hands what its
// collectors gather (../collect.ts) to OpenCode's front ends, the TUI
// (../tui.tsx) and the desktop app (../desktop/gui.tsx), through the client
// they share (client.ts).
// Calls and events carry the location they are for: one directory's
// repository, and the host's jobs and NixOS switch.
import { Rpc } from "@opencode/plugin/rpc";
import type * as M from "./model";

export type SectionID = "vcs" | "ci" | "jobs" | "tasks" | "deploy";

/** One source's latest state. */
export interface Section<T> {
  readonly data?: T;
  readonly error?: string;
  /** When data last arrived. */
  readonly updated?: number;
  readonly loading: boolean;
}

/** A directory's repository: version control, CI, and luvus tasks. */
export interface RepoState {
  readonly vcs: Section<M.VcsData>;
  readonly ci: Section<M.CiView>;
  readonly tasks: Section<M.TaskView>;
}

/** The host's background jobs and staged NixOS switch. */
export interface HostState {
  /** `job-log` and ci MCP jobs, from cross.stream. */
  readonly jobs: Section<readonly M.Job[]>;
  /** Claude Code's background tasks, from the Fieldnotes records. */
  readonly claude: Section<readonly M.Job[]>;
  readonly deploy: Section<M.DeployState>;
}

/** Everything the views draw for one directory: `state`'s answer. */
export interface Snapshot {
  readonly version: string;
  readonly directory: string;
  readonly repo: RepoState;
  readonly host: HostState;
}

/** Something a person should hear about now, such as CI turning red. */
export interface Notice {
  /** The same for every location that announces it, so a front end shows it once. */
  readonly id: string;
  readonly variant: "error" | "warning" | "success" | "info";
  readonly title: string;
  readonly message: string;
}

const string = { type: "string" } as const;

export const WorkflowStatus = Rpc.define({
  id: "workflow-status",
  methods: {
    /**
     * The location's `Snapshot`, or `{ version, unchanged: true }` while it is
     * still `since`. Asking keeps the location's collectors running: a front
     * end that stops asking for a minute stops watching.
     */
    state: {
      input: {
        type: "object",
        properties: { since: string },
        additionalProperties: false,
      },
      output: { type: "object" },
    },
    /** Read one section, or every section, again now. */
    refresh: {
      input: {
        type: "object",
        properties: {
          section: {
            type: "string",
            enum: ["vcs", "ci", "jobs", "tasks", "deploy"],
          },
        },
        additionalProperties: false,
      },
      output: { type: "object", additionalProperties: false },
    },
    /**
     * Act on a luvus object a row shows, or on the board itself (`project`):
     * one of `ACTIONS` in luvus.ts, with the answers to its inputs as
     * `values`. Most run in the background: the answer is `{ log }`, the file
     * its output goes to, and a notice reports how it ended. One that shows
     * its output answers `{ output }`. `refused` when it does not apply, an
     * answer will not do, or something already runs on the object.
     */
    act: {
      input: {
        type: "object",
        properties: {
          kind: {
            type: "string",
            enum: ["project", "task", "worktree", "lease", "agent"],
          },
          id: string,
          action: string,
          values: { type: "object", additionalProperties: string },
        },
        required: ["kind", "id", "action"],
        additionalProperties: false,
      },
      output: { type: "object" },
      errors: {
        refused: {
          type: "object",
          properties: { reason: string },
          required: ["reason"],
        },
      },
    },
  },
  events: {
    /** The location's state moved past `version`: ask `state` for it. */
    changed: {
      schema: {
        type: "object",
        properties: { version: string },
        required: ["version"],
      },
    },
    /** A `Notice`, for a toast and, for an error, the user's attention. */
    notice: {
      schema: {
        type: "object",
        properties: {
          id: string,
          variant: {
            type: "string",
            enum: ["error", "warning", "success", "info"],
          },
          title: string,
          message: string,
        },
        required: ["id", "variant", "title", "message"],
      },
    },
  },
});
