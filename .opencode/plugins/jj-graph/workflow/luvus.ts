// luvus in the workflow views: the objects of a repository's board — its tasks,
// worktrees, path leases, and the agents working in it — read from luvus's
// JSON, the Tasks section's rows and summary, and what a person can do to each
// object. Every action is one `luvus` (or `luvus-ship`) command; this module
// decides when it applies and builds its arguments, and the server part
// (collect.ts) runs it. Pure, and tested by luvus.test.ts.
import {
  basename,
  duration,
  number,
  record,
  strings,
  text,
  worst,
  type ActionInput,
  type ObjectKind,
  type ObjectRef,
  type Row,
  type RowAction,
  type Summary,
  type Tone,
} from "./core";

// ---- Tasks -----------------------------------------------------------------

export interface Task {
  readonly id: string;
  readonly title: string;
  readonly status: string;
  readonly branch?: string;
  readonly worktree?: string;
  readonly gate?: string;
  readonly prompt?: string;
  readonly paths: readonly string[];
  readonly deps: readonly string[];
  readonly notes: readonly string[];
  /** What luvus kept from its runs, such as a failed gate's output. */
  readonly outputs: readonly string[];
  /** The project the task belongs to: its checkout, or that checkout's `.git`. */
  readonly root?: string;
  readonly updated?: number;
}

/** `luvus task list --json`. */
export function parseTasks(input: unknown): Task[] {
  const tasks = record(record(input).result).tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.flatMap((item) => {
    const task = record(item);
    const id = text(task.id);
    if (!id) return [];
    return [
      {
        id,
        title: text(task.title) ?? "",
        status: text(task.status) ?? "unknown",
        branch: text(task.branch),
        worktree: text(task.worktree),
        gate: text(task.gate),
        prompt: text(task.prompt),
        paths: strings(task.paths),
        deps: strings(task.deps),
        notes: strings(task.notes),
        outputs: strings(task.outputs),
        root: text(record(task.project).root),
        updated: number(task.updated),
      },
    ];
  });
}

export function projectRoot(root: string): string {
  return root.replace(/\/+$/, "").replace(/\/\.git$/, "");
}

export function projectTasks(tasks: readonly Task[], root: string): Task[] {
  const wanted = projectRoot(root);
  return tasks.filter(
    (task) => task.root !== undefined && projectRoot(task.root) === wanted,
  );
}

const finishedStatus = new Set(["done", "merged", "cancelled"]);
const statusOrder: Readonly<Record<string, number>> = {
  blocked: 0,
  failed: 0,
  review: 1,
  running: 2,
  claimed: 3,
  queued: 4,
};

export function taskTone(status: string): Tone {
  switch (status) {
    case "blocked":
    case "failed":
      return "error";
    case "review":
      return "warn";
    case "running":
    case "claimed":
      return "busy";
    case "done":
    case "merged":
      return "ok";
    default:
      return "idle";
  }
}

/**
 * The task this checkout works on: the one whose worktree it is, or whose
 * branch it has. A worktree made with `luvus worktree create luvus/ID` leaves
 * the task without a branch, so its `luvus/ID` branch names it too.
 */
export function currentTask(
  tasks: readonly Task[],
  here: { readonly root?: string; readonly branch?: string },
): Task | undefined {
  return (
    tasks.find(
      (task) =>
        here.root !== undefined &&
        task.worktree !== undefined &&
        projectRoot(task.worktree) === projectRoot(here.root),
    ) ??
    tasks.find(
      (task) =>
        here.branch !== undefined &&
        (task.branch === here.branch || here.branch === `luvus/${task.id}`),
    )
  );
}

// ---- Worktrees, leases, and agents -----------------------------------------

export interface Worktree {
  readonly path: string;
  readonly branch?: string;
  readonly head?: string;
  /** The repository's main checkout. */
  readonly main: boolean;
}

/** `luvus worktree list`, run in the repository. */
export function parseWorktrees(input: unknown): Worktree[] {
  const list = record(record(input).result).worktrees;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const worktree = record(item);
    const path = text(worktree.path);
    if (!path) return [];
    return [
      {
        path,
        branch: text(worktree.branch),
        head: text(worktree.head),
        main: worktree.main === true,
      },
    ];
  });
}

/** luvus's own worktrees, such as `__integration`, which it merges in: not a person's to remove. */
export const internalWorktree = (worktree: Worktree) =>
  basename(worktree.path).startsWith("__");

export interface Lease {
  readonly id: string;
  readonly task?: string;
  readonly paths: readonly string[];
  readonly acquired?: number;
}

/** `luvus lease list`. */
export function parseLeases(input: unknown): Lease[] {
  const list = record(record(input).result).leases;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const lease = record(item);
    const id = text(lease.id);
    if (!id) return [];
    const acquired = number(lease.acquired);
    return [
      {
        id,
        task: text(lease.task),
        paths: strings(lease.paths),
        acquired: acquired === undefined ? undefined : acquired * 1000,
      },
    ];
  });
}

export interface Agent {
  /** The pane it runs in, which luvus's agent commands take as their target. */
  readonly pane: string;
  readonly name?: string;
  readonly agent: string;
  readonly status: string;
  readonly title?: string;
  readonly cwd?: string;
  readonly branch?: string;
  /** Its repository's Git directory. */
  readonly repo?: string;
}

/** `luvus agent list`. */
export function parseAgents(input: unknown): Agent[] {
  const list = record(record(input).result).agents;
  if (!Array.isArray(list)) return [];
  return list.flatMap((item) => {
    const agent = record(item);
    const pane =
      text(agent.pane) ??
      (typeof agent.pane === "number" ? String(agent.pane) : undefined);
    if (!pane || agent.is_agent === false) return [];
    return [
      {
        pane,
        name: text(agent.name),
        agent: text(agent.display_agent) ?? text(agent.agent) ?? "agent",
        status: text(agent.status) ?? "unknown",
        title: text(agent.agent_session_title),
        cwd: text(agent.cwd),
        branch: text(agent.branch),
        repo: text(agent.repo),
      },
    ];
  });
}

export function projectAgents(agents: readonly Agent[], root: string): Agent[] {
  const wanted = projectRoot(root);
  return agents.filter(
    (agent) => agent.repo !== undefined && projectRoot(agent.repo) === wanted,
  );
}

export function agentTone(status: string): Tone {
  switch (status) {
    case "working":
    case "running":
    case "busy":
      return "busy";
    case "waiting":
    case "needs_input":
    case "blocked":
      return "warn";
    case "error":
    case "failed":
      return "error";
    default:
      return "idle";
  }
}

/** The agent working on a task: in its worktree, or on its branch. */
export function taskAgent(
  agents: readonly Agent[],
  task: Task,
): Agent | undefined {
  return agents.find(
    (agent) =>
      (task.worktree !== undefined &&
        agent.cwd !== undefined &&
        projectRoot(agent.cwd) === projectRoot(task.worktree)) ||
      (agent.branch !== undefined &&
        (agent.branch === task.branch || agent.branch === `luvus/${task.id}`)),
  );
}

// ---- The board, as the Tasks section shows it -------------------------------

/** An action started from a workflow view, while it runs. */
export interface RunningAction {
  readonly kind: ObjectKind;
  readonly action: string;
  readonly since: number;
  /** Where its output goes. */
  readonly log: string;
}

export interface TaskView {
  readonly tasks: readonly Task[];
  readonly current?: Task;
  /** The repository's checkout, which project-wide actions run in. */
  readonly root?: string;
  readonly worktrees?: readonly Worktree[];
  readonly leases?: readonly Lease[];
  readonly agents?: readonly Agent[];
  /** `luvus-ship` is installed, so a task can be delivered in one step. */
  readonly ship?: boolean;
  /** The action running on each object, by `objectKey`. */
  readonly running?: Readonly<Record<string, RunningAction>>;
}

export const objectKey = (object: ObjectRef) => `${object.kind}:${object.id}`;

export function activeTasks(data: TaskView): Task[] {
  return data.tasks
    .filter(
      (task) =>
        !finishedStatus.has(task.status) && task.id !== data.current?.id,
    )
    .sort(
      (a, b) =>
        (statusOrder[a.status] ?? 5) - (statusOrder[b.status] ?? 5) ||
        Number(a.id.replace(/\D/g, "")) - Number(b.id.replace(/\D/g, "")),
    );
}

// ---- Actions ----------------------------------------------------------------

/** The program and arguments an action runs, and where. */
export interface Command {
  readonly program: "luvus" | "luvusShip";
  readonly args: readonly string[];
  /** The task's worktree, or the repository for project-wide commands. */
  readonly cwd?: string;
}

/** The object an action acts on, with what it needs to know about the board. */
export type Target =
  | { readonly kind: "project"; readonly root: string }
  | { readonly kind: "task"; readonly task: Task }
  | { readonly kind: "worktree"; readonly worktree: Worktree; readonly task?: Task }
  | { readonly kind: "lease"; readonly lease: Lease }
  | { readonly kind: "agent"; readonly agent: Agent };

/** What the board says about what can be done. */
export interface Can {
  readonly ship?: boolean;
}

type Values = Readonly<Record<string, string>>;

export interface ActionSpec {
  readonly kind: ObjectKind;
  readonly id: string;
  readonly title: string;
  readonly label: string;
  /** What the row says while it runs. */
  readonly busy: string;
  readonly inputs?: readonly ActionInput[];
  readonly confirm?: string;
  readonly danger?: true;
  /** It runs at once and its output is shown. */
  readonly show?: true;
  readonly available: (target: Target, can: Can) => boolean;
  readonly command: (target: Target, values: Values) => Command;
}

/** Claimed by a worker, or back from one: work that has not passed its gate. */
const inProgress = new Set(["claimed", "running", "review", "blocked", "failed"]);

const task = (target: Target) => (target as Extract<Target, { kind: "task" }>).task;
const worktree = (target: Target) =>
  (target as Extract<Target, { kind: "worktree" }>).worktree;
const lease = (target: Target) => (target as Extract<Target, { kind: "lease" }>).lease;
const agent = (target: Target) => (target as Extract<Target, { kind: "agent" }>).agent;
const root = (target: Target) =>
  (target as Extract<Target, { kind: "project" }>).root;

/** A list input's words. */
export const words = (value: string | undefined): string[] =>
  (value ?? "").split(/\s+/).filter(Boolean);

/** `--flag value` when the value was given. */
const option = (flag: string, value: string | undefined): string[] =>
  value ? [flag, value] : [];

const agentInput: ActionInput = {
  name: "agent",
  title: "Which agent runs it?",
  type: "text",
  placeholder: "luvus's default, or a command such as claude or codex",
  optional: true,
};
const modeInput: ActionInput = {
  name: "mode",
  title: "Where does it work?",
  type: "choice",
  choices: [
    { value: "worktree", title: "Its own worktree (luvus's default)" },
    { value: "workspace", title: "A workspace in this checkout" },
  ],
};

export const ACTIONS: readonly ActionSpec[] = [
  // The repository's board as a whole.
  {
    kind: "project",
    id: "add",
    title: "New task…",
    label: "new task",
    busy: "adding a task",
    inputs: [
      { name: "title", title: "Task title", type: "text" },
      {
        name: "prompt",
        title: "What should the agent do?",
        type: "text",
        placeholder: "The task's prompt; empty uses the title",
        optional: true,
      },
      {
        name: "paths",
        title: "Which paths will it touch?",
        type: "list",
        placeholder: "Globs, separated by spaces, for its leases",
        optional: true,
      },
      {
        name: "deps",
        title: "Which tasks must finish first?",
        type: "list",
        placeholder: "Task ids, such as t12 t14",
        optional: true,
      },
      {
        name: "gate",
        title: "Its quality gate",
        type: "text",
        placeholder: "A command luvus runs before it is done",
        optional: true,
      },
    ],
    available: () => true,
    command: (target, values) => {
      const paths = words(values.paths);
      const deps = words(values.deps);
      return {
        program: "luvus",
        args: [
          "task",
          "add",
          values.title ?? "",
          ...option("--prompt", values.prompt),
          ...(paths.length > 0 ? ["--paths", ...paths] : []),
          ...deps.flatMap((dep) => ["--dep", dep]),
          ...option("--gate", values.gate),
        ],
        cwd: root(target),
      };
    },
  },
  {
    kind: "project",
    id: "next",
    title: "Start the next ready task",
    label: "start next",
    busy: "starting the next task",
    inputs: [agentInput, modeInput],
    available: () => true,
    command: (target, values) => ({
      program: "luvus",
      args: [
        "task",
        "next",
        "--start",
        ...option("--agent", values.agent),
        ...option("--mode", values.mode),
      ],
      cwd: root(target),
    }),
  },
  {
    kind: "project",
    id: "worktree",
    title: "New worktree…",
    label: "new worktree",
    busy: "creating a worktree",
    inputs: [
      {
        name: "branch",
        title: "Branch for the new worktree",
        type: "text",
        placeholder: "luvus/name",
      },
    ],
    available: () => true,
    command: (target, values) => ({
      program: "luvus",
      args: ["worktree", "create", values.branch ?? ""],
      cwd: root(target),
    }),
  },
  {
    kind: "project",
    id: "mission",
    title: "Open Mission Control",
    label: "mission control",
    busy: "opening Mission Control",
    available: () => true,
    command: (target) => ({
      program: "luvus",
      args: ["mission", "open"],
      cwd: root(target),
    }),
  },

  // Tasks. Delivering comes first: it is what a finished task waits for.
  {
    kind: "task",
    id: "deliver",
    title: "Deliver: gate it and merge it into luvus/integration",
    label: "deliver",
    busy: "delivering",
    available: (target, can) =>
      can.ship === true &&
      task(target).worktree !== undefined &&
      inProgress.has(task(target).status),
    // luvus-ship runs from the task's worktree.
    command: (target) => ({
      program: "luvusShip",
      args: ["--task", task(target).id],
      cwd: task(target).worktree,
    }),
  },
  {
    kind: "task",
    id: "deliver-main",
    title: "Deliver to main: also push luvus/integration to main now",
    label: "deliver to main",
    busy: "delivering to main",
    confirm:
      "This gates and merges the task, then delivers luvus/integration to main, which every host on main takes.",
    available: (target, can) =>
      can.ship === true &&
      task(target).worktree !== undefined &&
      inProgress.has(task(target).status),
    command: (target) => ({
      program: "luvusShip",
      args: ["--task", task(target).id, "--deliver"],
      cwd: task(target).worktree,
    }),
  },
  {
    kind: "task",
    id: "done",
    title: "Mark done: run its gate",
    label: "done",
    busy: "gating",
    available: (target) => inProgress.has(task(target).status),
    command: (target) => ({
      program: "luvus",
      args: ["task", "done", task(target).id],
    }),
  },
  {
    kind: "task",
    id: "merge",
    title: "Merge into luvus/integration",
    label: "merge",
    busy: "merging",
    available: (target) => task(target).status === "done",
    command: (target) => ({
      program: "luvus",
      args: ["task", "merge", task(target).id],
    }),
  },
  {
    kind: "task",
    id: "start",
    title: "Start a worker on it…",
    label: "start",
    busy: "starting",
    inputs: [
      agentInput,
      modeInput,
      {
        name: "branch",
        title: "Branch for its worktree",
        type: "text",
        placeholder: "luvus's default, luvus/ID",
        optional: true,
      },
    ],
    available: (target) => task(target).status === "queued",
    command: (target, values) => ({
      program: "luvus",
      args: [
        "task",
        "start",
        task(target).id,
        ...option("--agent", values.agent),
        ...option("--mode", values.mode),
        ...option("--branch", values.branch),
        "--no-focus",
      ],
    }),
  },
  {
    kind: "task",
    id: "note",
    title: "Add a note…",
    label: "note",
    busy: "noting",
    inputs: [{ name: "note", title: "Note", type: "text" }],
    available: () => true,
    command: (target, values) => ({
      program: "luvus",
      args: ["task", "update", task(target).id, "--note", values.note ?? ""],
    }),
  },
  {
    kind: "task",
    id: "prompt",
    title: "Change its prompt…",
    label: "prompt",
    busy: "updating",
    inputs: [{ name: "prompt", title: "The task's prompt", type: "text" }],
    available: (target) => !finishedStatus.has(task(target).status),
    command: (target, values) => ({
      program: "luvus",
      args: ["task", "update", task(target).id, "--prompt", values.prompt ?? ""],
    }),
  },
  {
    kind: "task",
    id: "lease",
    title: "Lease paths for it…",
    label: "lease",
    busy: "leasing",
    inputs: [
      {
        name: "paths",
        title: "Paths to reserve",
        type: "list",
        placeholder: "Globs, separated by spaces",
      },
    ],
    available: (target) => !finishedStatus.has(task(target).status),
    command: (target, values) => ({
      program: "luvus",
      args: ["lease", "acquire", ...words(values.paths), "--task", task(target).id],
    }),
  },
  {
    kind: "task",
    id: "open",
    title: "Open its worktree in luvus",
    label: "open in luvus",
    busy: "opening",
    available: (target) => task(target).worktree !== undefined,
    command: (target) => ({
      program: "luvus",
      args: ["worktree", "open", task(target).worktree ?? ""],
    }),
  },
  {
    kind: "task",
    id: "retry",
    title: "Retry: queue a fresh attempt",
    label: "retry",
    busy: "queueing",
    available: (target) =>
      ["failed", "blocked", "review"].includes(task(target).status),
    command: (target) => ({
      program: "luvus",
      args: ["task", "retry", task(target).id],
    }),
  },
  {
    kind: "task",
    id: "release",
    title: "Release: return it to the queue",
    label: "release",
    busy: "releasing",
    available: (target) =>
      task(target).status === "claimed" || task(target).status === "running",
    command: (target) => ({
      program: "luvus",
      args: ["task", "release", task(target).id],
    }),
  },
  {
    kind: "task",
    id: "delete",
    title: "Delete it from the board",
    label: "delete",
    busy: "deleting",
    confirm: "The task leaves the board. Its branch and worktree stay.",
    danger: true,
    available: (target) => !["claimed", "running"].includes(task(target).status),
    command: (target) => ({
      program: "luvus",
      args: ["task", "delete", task(target).id],
    }),
  },

  // Worktrees.
  {
    kind: "worktree",
    id: "open",
    title: "Open it as a luvus workspace",
    label: "open in luvus",
    busy: "opening",
    available: () => true,
    command: (target) => ({
      program: "luvus",
      args: ["worktree", "open", worktree(target).path],
    }),
  },
  {
    kind: "worktree",
    id: "remove",
    title: "Remove it",
    label: "remove",
    busy: "removing",
    confirm:
      "The worktree's directory goes; its branch stays. luvus refuses while a task, lease, or live agent still uses it.",
    danger: true,
    available: (target) =>
      !worktree(target).main && !internalWorktree(worktree(target)),
    command: (target) => ({
      program: "luvus",
      args: ["worktree", "remove", worktree(target).path],
    }),
  },
  {
    kind: "worktree",
    id: "force-remove",
    title: "Remove it, discarding its changes",
    label: "force remove",
    busy: "removing",
    confirm:
      "The worktree's directory goes even with uncommitted changes in it, which are lost. Its branch stays.",
    danger: true,
    available: (target) =>
      !worktree(target).main && !internalWorktree(worktree(target)),
    command: (target) => ({
      program: "luvus",
      args: ["worktree", "remove", worktree(target).path, "--force"],
    }),
  },

  // Leases.
  {
    kind: "lease",
    id: "release",
    title: "Release the lease",
    label: "release",
    busy: "releasing",
    available: () => true,
    command: (target) => ({
      program: "luvus",
      args: ["lease", "release", lease(target).id],
    }),
  },

  // Agents.
  {
    kind: "agent",
    id: "prompt",
    title: "Prompt it…",
    label: "prompt",
    busy: "prompting",
    inputs: [{ name: "text", title: "Message for the agent", type: "text" }],
    available: () => true,
    command: (target, values) => ({
      program: "luvus",
      args: ["agent", "prompt", agent(target).pane, values.text ?? ""],
    }),
  },
  {
    kind: "agent",
    id: "read",
    title: "Read its recent output",
    label: "read",
    busy: "reading",
    show: true,
    available: () => true,
    command: (target) => ({
      program: "luvus",
      args: ["agent", "read", agent(target).pane, "--lines", "120"],
    }),
  },
  {
    kind: "agent",
    id: "interrupt",
    title: "Interrupt it (Esc)",
    label: "interrupt",
    busy: "interrupting",
    available: () => true,
    command: (target) => ({
      program: "luvus",
      args: ["agent", "keys", agent(target).pane, "esc"],
    }),
  },
];

export function actionSpec(kind: ObjectKind, id: string): ActionSpec | undefined {
  return ACTIONS.find((spec) => spec.kind === kind && spec.id === id);
}

/** How an object is named to the `act` RPC. */
export function targetRef(target: Target): ObjectRef {
  switch (target.kind) {
    case "project":
      return { kind: "project", id: "" };
    case "task":
      return { kind: "task", id: target.task.id };
    case "worktree":
      return { kind: "worktree", id: target.worktree.path };
    case "lease":
      return { kind: "lease", id: target.lease.id };
    case "agent":
      return { kind: "agent", id: target.agent.pane };
  }
}

/** Finds the object a request names on the board, as the server part does before acting. */
export function findTarget(data: TaskView, object: ObjectRef): Target | undefined {
  switch (object.kind) {
    case "project":
      return data.root ? { kind: "project", root: data.root } : undefined;
    case "task": {
      const found = data.tasks.find((candidate) => candidate.id === object.id);
      return found && { kind: "task", task: found };
    }
    case "worktree": {
      const found = data.worktrees?.find((candidate) => candidate.path === object.id);
      return found && { kind: "worktree", worktree: found };
    }
    case "lease": {
      const found = data.leases?.find((candidate) => candidate.id === object.id);
      return found && { kind: "lease", lease: found };
    }
    case "agent": {
      const found = data.agents?.find((candidate) => candidate.pane === object.id);
      return found && { kind: "agent", agent: found };
    }
  }
}

/**
 * Checks the answers an action needs, and returns why they will not do. Every
 * answer reaches luvus as its own argument, never through a shell; a
 * positional one still must not start with `-`, or luvus would read it as an
 * option.
 */
export function checkValues(spec: ActionSpec, values: Values): string | undefined {
  for (const input of spec.inputs ?? []) {
    const value = (values[input.name] ?? "").trim();
    if (!value) {
      if (input.optional) continue;
      return `${input.title}: an answer is needed.`;
    }
    if (input.type === "choice" && !input.choices?.some((choice) => choice.value === value))
      return `${input.title}: ${value} is not one of the choices.`;
    if (input.type === "list" ? words(value).some((word) => word.startsWith("-")) : value.startsWith("-"))
      return `${input.title}: an answer cannot start with “-”.`;
  }
  return undefined;
}

/** The answers as given, trimmed, without the empty ones. */
export function cleanValues(values: Values): Record<string, string> {
  return Object.fromEntries(
    Object.entries(values)
      .map(([name, value]) => [name, value.trim()] as const)
      .filter(([, value]) => value !== ""),
  );
}

export function commandLine(command: Command): string {
  return [
    command.program === "luvusShip" ? "luvus-ship" : "luvus",
    ...command.args.map((arg) => (/^[\w@./:=+,-]+$/.test(arg) ? arg : JSON.stringify(arg))),
  ].join(" ");
}

/** The command as a menu shows it, with `<name>` for each answer it asks for. */
function template(spec: ActionSpec, target: Target): string {
  const values = Object.fromEntries(
    (spec.inputs ?? []).map((input) => [input.name, `<${input.name}>`]),
  );
  return commandLine(spec.command(target, values)).replace(/"(<\w+>)"/g, "$1");
}

/** Every action that applies to an object, as its row offers them. */
export function actionsFor(target: Target, can: Can = {}): RowAction[] {
  const object = targetRef(target);
  return ACTIONS.filter(
    (spec) => spec.kind === target.kind && spec.available(target, can),
  ).map((spec) => ({
    object,
    action: spec.id,
    title: spec.title,
    label: spec.label,
    command: template(spec, target),
    ...(spec.inputs ? { inputs: spec.inputs } : {}),
    ...(spec.confirm ? { confirm: spec.confirm } : {}),
    ...(spec.danger ? { danger: true } : {}),
    ...(spec.show ? { show: true } : {}),
  }));
}

/** What `luvus agent read` printed: its text, or the output as it came. */
export function shownOutput(stdout: string): string {
  try {
    const value = text(record(record(JSON.parse(stdout)).result).text);
    if (value !== undefined) return value;
  } catch {
    // Not JSON: show it as it is.
  }
  return stdout;
}

// ---- Rows --------------------------------------------------------------------

function runningOn(data: TaskView, target: Target, now: number) {
  const run = data.running?.[objectKey(targetRef(target))];
  if (!run) return undefined;
  const spec = actionSpec(run.kind, run.action);
  return { run, busy: `${spec?.busy ?? run.action} for ${duration(now - run.since)}` };
}

function taskRow(task: Task, here: boolean, data: TaskView, now: number): Row {
  const target: Target = { kind: "task", task };
  const running = runningOn(data, target, now);
  const worker = taskAgent(data.agents ?? [], task);
  const lastOutput = task.outputs.at(-1);
  return {
    key: `task:${task.id}`,
    group: "Tasks",
    tone: running ? "busy" : taskTone(task.status),
    label: `${here ? "◆ " : ""}${task.id} ${task.title}`,
    detail: [
      running?.busy,
      task.status,
      worker ? `${worker.agent} ${worker.status}` : undefined,
      task.branch,
    ]
      .filter(Boolean)
      .join(" · "),
    copy: running?.run.log ?? task.worktree ?? task.id,
    lines: [
      `${task.id} ${task.title}`,
      `status ${task.status}${here ? " · this checkout's task" : ""}`,
      ...(running ? [`${running.busy}`, `log ${running.run.log}`] : []),
      ...(worker ? [`agent ${worker.agent} in pane ${worker.pane}: ${worker.status}`] : []),
      ...(task.branch ? [`branch ${task.branch}`] : []),
      ...(task.worktree ? [`worktree ${task.worktree}`] : []),
      ...(task.paths.length > 0 ? [`paths ${task.paths.join(" ")}`] : []),
      ...(task.deps.length > 0 ? [`after ${task.deps.join(" ")}`] : []),
      ...(task.gate ? [`gate ${task.gate}`] : []),
      ...(task.prompt ? [`prompt ${task.prompt}`] : []),
      ...task.notes,
      ...(lastOutput ? ["last output:", ...lastOutput.split("\n").slice(-20)] : []),
    ],
    // One action at a time: an object with one running offers none.
    actions: running ? [] : actionsFor(target, { ship: data.ship }),
  };
}

function worktreeRow(worktree: Worktree, data: TaskView, now: number): Row {
  const owner = data.tasks.find(
    (candidate) =>
      candidate.worktree !== undefined &&
      projectRoot(candidate.worktree) === projectRoot(worktree.path),
  );
  const target: Target = { kind: "worktree", worktree, task: owner };
  const running = runningOn(data, target, now);
  return {
    key: `worktree:${worktree.path}`,
    group: "Worktrees",
    tone: running ? "busy" : "idle",
    label: basename(worktree.path),
    detail: [
      running?.busy,
      worktree.branch ?? (worktree.head ? worktree.head.slice(0, 8) : undefined),
      owner ? `${owner.id} ${owner.status}` : undefined,
      internalWorktree(worktree) ? "luvus's own" : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
    copy: worktree.path,
    lines: [
      worktree.path,
      ...(worktree.branch ? [`branch ${worktree.branch}`] : []),
      ...(worktree.head ? [`head ${worktree.head}`] : []),
      ...(owner ? [`task ${owner.id} ${owner.title} (${owner.status})`] : []),
      ...(running ? [`${running.busy}`, `log ${running.run.log}`] : []),
    ],
    actions: running ? [] : actionsFor(target),
  };
}

function leaseRow(lease: Lease, data: TaskView, now: number): Row {
  const target: Target = { kind: "lease", lease };
  const running = runningOn(data, target, now);
  return {
    key: `lease:${lease.id}`,
    group: "Leases",
    tone: running ? "busy" : "idle",
    label: `${lease.id} ${lease.paths.join(" ")}`,
    detail: [
      running?.busy,
      lease.task,
      lease.acquired ? `${duration(now - lease.acquired)} ago` : undefined,
    ]
      .filter(Boolean)
      .join(" · "),
    copy: lease.paths.join(" "),
    lines: [
      `lease ${lease.id}${lease.task ? ` for ${lease.task}` : ""}`,
      ...lease.paths,
    ],
    actions: running ? [] : actionsFor(target),
  };
}

function agentRow(agent: Agent, data: TaskView, now: number): Row {
  const target: Target = { kind: "agent", agent };
  const running = runningOn(data, target, now);
  return {
    key: `agent:${agent.pane}`,
    group: "Agents",
    tone: running ? "busy" : agentTone(agent.status),
    label: `${agent.name ?? agent.agent} ${agent.title ?? basename(agent.cwd ?? "")}`,
    detail: [running?.busy, agent.status, agent.branch, `pane ${agent.pane}`]
      .filter(Boolean)
      .join(" · "),
    copy: agent.cwd ?? agent.pane,
    lines: [
      `${agent.agent} in pane ${agent.pane}: ${agent.status}`,
      ...(agent.title ? [agent.title] : []),
      ...(agent.cwd ? [`in ${agent.cwd}`] : []),
      ...(agent.branch ? [`branch ${agent.branch}`] : []),
    ],
    actions: running ? [] : actionsFor(target),
  };
}

/** The Tasks section: the open tasks, then the worktrees, leases, and agents. */
export function taskRows(data: TaskView, now = Date.now()): Row[] {
  const projectIds = new Set(data.tasks.map((candidate) => candidate.id));
  return [
    ...(data.current ? [taskRow(data.current, true, data, now)] : []),
    ...activeTasks(data).map((candidate) => taskRow(candidate, false, data, now)),
    ...(data.worktrees ?? [])
      .filter((candidate) => !candidate.main)
      .map((candidate) => worktreeRow(candidate, data, now)),
    // A lease belongs here when its task does.
    ...(data.leases ?? [])
      .filter((candidate) => candidate.task !== undefined && projectIds.has(candidate.task))
      .map((candidate) => leaseRow(candidate, data, now)),
    ...(data.agents ?? []).map((candidate) => agentRow(candidate, data, now)),
  ];
}

/** What can be done to the board as a whole. */
export function projectActions(data: TaskView): RowAction[] {
  return data.root ? actionsFor({ kind: "project", root: data.root }) : [];
}

export function summarizeTasks(data: TaskView): Summary {
  const active = activeTasks(data);
  const counts = new Map<string, number>();
  for (const candidate of active)
    counts.set(candidate.status, (counts.get(candidate.status) ?? 0) + 1);
  const others = [...counts.entries()]
    .sort(([a], [b]) => (statusOrder[a] ?? 5) - (statusOrder[b] ?? 5))
    .map(([status, count]) => `${count} ${status}`);
  const running = Object.entries(data.running ?? {}).map(([key, run]) => {
    const id = key.slice(key.indexOf(":") + 1);
    return `${actionSpec(run.kind, run.action)?.busy ?? run.action} ${run.kind === "task" ? id : basename(id)}`;
  });
  const parts = [
    ...running,
    data.current ? `${data.current.id} ${data.current.status}` : undefined,
    ...others,
  ].filter(Boolean);
  return {
    tone: worst([
      ...(running.length > 0 ? ["busy" as const] : []),
      ...(data.current ? [taskTone(data.current.status)] : []),
      ...active.map((candidate) =>
        taskTone(candidate.status) === "error" ? "error" : "idle",
      ),
    ]),
    text: parts.length > 0 ? parts.join(" · ") : "no open tasks",
  };
}
