// The jj-graph RPC: how the server plugin hands the repository's graph, jjr's
// reading of it, and the dry-run plan to OpenCode's front ends (the TUI and the
// desktop app), and how a front end adds to that plan. Calls and events carry
// the location they are for.
//
// There is one plan per directory, and the agent shares it: what a person does
// in the graph lands in the same `jj-graph mcp` process as the agent's
// `dry_run` calls, so either can undo, apply or discard the other's steps.
import { Rpc } from "@opencode/plugin/rpc"

const object = { type: "object" } as const
const string = { type: "string" } as const
/** jj-graph is not running for the directory, or cannot read the repository. */
const unavailable = { type: "object", properties: { reason: string }, required: ["reason"] } as const
/** jj or the jjr guardrails turned the command down; `reason` says why and what to do instead. */
const refused = { type: "object", properties: { reason: string }, required: ["reason"] } as const

export const JjGraph = Rpc.define({
  id: "jj-graph",
  methods: {
    /** Everything the views draw: `State` in model.ts, now or (`at`) as an earlier operation left it. */
    state: {
      input: {
        type: "object",
        properties: { revset: string, at: string },
        additionalProperties: false,
      },
      output: object,
      errors: { unavailable },
    },
    /** Re-read the repository now, as after an edit OpenCode did not see. */
    refresh: {
      input: { type: "object", additionalProperties: false },
      output: object,
    },
    /**
     * Add one jj command to the dry-run plan, as `args` or as a `command` line.
     * Answers `StepResult` in tools.ts.
     */
    run: {
      input: {
        type: "object",
        properties: { args: { type: "array", items: string }, command: string, revset: string },
        additionalProperties: false,
      },
      output: object,
      errors: { unavailable, refused },
    },
    /** Undo or redo steps, discard the plan, or apply it (`PlanResult` in tools.ts). */
    plan: {
      input: {
        type: "object",
        properties: {
          action: { type: "string", enum: ["undo", "redo", "discard", "apply"] },
          count: { type: "integer", minimum: 1 },
        },
        required: ["action"],
        additionalProperties: false,
      },
      output: object,
      errors: { unavailable, refused },
    },
    /**
     * Undo an apply and nothing else (`undo_apply`): the operation it was merged
     * onto is restored on top of it and merged with everything since, so other
     * workspaces' and agents' work stays. Takes `ApplyUndo` from tools.ts.
     */
    undoApply: {
      input: {
        type: "object",
        properties: { op: string, before: string },
        required: ["op", "before"],
        additionalProperties: false,
      },
      output: object,
      errors: { unavailable, refused },
    },
    /** A revision's description and files (`stat`) or Git-style diff (`diff`): `{ text }`. */
    show: {
      input: {
        type: "object",
        properties: { rev: string, mode: { type: "string", enum: ["stat", "diff"] }, at: string },
        required: ["rev"],
        additionalProperties: false,
      },
      output: object,
      errors: { unavailable, refused },
    },
    /** Every version a change has had, newest first: `{ versions: Version[] }` in tools.ts. */
    evolog: {
      input: {
        type: "object",
        properties: { rev: string, at: string },
        required: ["rev"],
        additionalProperties: false,
      },
      output: object,
      errors: { unavailable, refused },
    },
  },
  events: {
    /** The state moved: `Summary` in model.ts, for sidebars; fetch `state` for the rest. */
    changed: {
      schema: {
        type: "object",
        properties: {
          version: { type: "string" },
          summary: object,
        },
        required: ["version", "summary"],
      },
    },
  },
})
