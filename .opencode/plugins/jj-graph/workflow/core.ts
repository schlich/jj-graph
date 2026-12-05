// What every section of the workflow views shares: tones, rows, the actions a
// row offers, summaries, and small parsing helpers. model.ts and luvus.ts both
// build on it, and model.ts re-exports it, so front ends import one module.
// Like them, nothing here imports OpenCode or a UI toolkit.

export type Tone = "ok" | "warn" | "error" | "busy" | "idle";

const severity: Readonly<Record<Tone, number>> = {
  idle: 0,
  ok: 1,
  busy: 2,
  warn: 3,
  error: 4,
};

/** The tone that needs the most attention. */
export function worst(tones: readonly Tone[]): Tone {
  return tones.reduce<Tone>(
    (result, tone) => (severity[tone] > severity[result] ? tone : result),
    "idle",
  );
}

export const glyph: Readonly<Record<Tone, string>> = {
  ok: "✓",
  warn: "!",
  error: "✗",
  busy: "●",
  idle: "·",
};

/** One selectable line in a section of the workflow panel. */
export interface Row {
  readonly key: string;
  readonly tone: Tone;
  readonly label: string;
  readonly detail?: string;
  /** What `o` opens and `y` copies. */
  readonly url?: string;
  /** What `y` copies when the row has no URL. */
  readonly copy?: string;
  /** The body of the row's DETAIL view. */
  readonly lines?: readonly string[];
  /**
   * The heading the row is listed under. A view draws it above the first row
   * of a run of rows with the same group; it is not a row of its own, so the
   * cursor never stops on it.
   */
  readonly group?: string;
  /** What can be done to the object the row shows, in menu order. */
  readonly actions?: readonly RowAction[];
}

/** The kinds of object an action can act on; `project` is the section's repository itself. */
export type ObjectKind = "project" | "task" | "worktree" | "lease" | "agent";

/** An object as the `act` RPC names it. */
export interface ObjectRef {
  readonly kind: ObjectKind;
  readonly id: string;
}

/** A value an action asks for before it runs. */
export interface ActionInput {
  readonly name: string;
  /** The question, as the dialog's title. */
  readonly title: string;
  /**
   * `text` is one line; `list` is several words, such as path globs or task
   * ids, separated by spaces; `choice` picks one of `choices`.
   */
  readonly type: "text" | "list" | "choice";
  readonly placeholder?: string;
  /** The answer filled in to start with. */
  readonly initial?: string;
  /** An empty answer is allowed, and leaves the option out. */
  readonly optional?: boolean;
  readonly choices?: readonly { readonly value: string; readonly title: string }[];
}

/** Something a person can do to a row's object, through the `act` RPC. */
export interface RowAction {
  readonly object: ObjectRef;
  readonly action: string;
  readonly title: string;
  /** A short name for the hint line and buttons. */
  readonly label: string;
  /** The command it runs, as a person would type it; `<name>` stands for an input. */
  readonly command: string;
  /** What it asks for first, in order. */
  readonly inputs?: readonly ActionInput[];
  /** Asked before it runs: it reaches past this machine or throws work away. */
  readonly confirm?: string;
  readonly danger?: boolean;
  /** It runs at once and its output is shown, instead of running in the background. */
  readonly show?: boolean;
}

/** A section's state in one line, for the sidebar and the home footer. */
export interface Summary {
  readonly tone: Tone;
  readonly text: string;
}

// ---- Helpers ---------------------------------------------------------------

export function basename(file: string): string {
  const trimmed = file.replace(/\/+$/, "");
  return trimmed.slice(trimmed.lastIndexOf("/") + 1) || trimmed;
}

export function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function number(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

export function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string")
    : [];
}

export function time(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "string") return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** A short elapsed time: 12s, 4m 05s, 1h 02m, 3d 4h. */
export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60)
    return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  const hours = Math.floor(minutes / 60);
  if (hours < 48) return `${hours}h ${String(minutes % 60).padStart(2, "0")}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}
