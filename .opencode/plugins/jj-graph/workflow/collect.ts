// Collectors for the workflow-status plugin, run by its server part (index.ts)
// inside the OpenCode server. Each source of state is read from the program or
// file it lives in, on a schedule that tightens while something is in flight,
// and again on the file-system events that signal a change. A hub starts its
// collectors when the first location watches it and stops them shortly after
// the last one goes; it announces each change, and each notice, to every
// location that watches it.
import { spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  watch,
  writeSync,
} from "node:fs";
import { open, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import * as M from "./model";
import type { HostState, Notice, RepoState, Section } from "./rpc";
import tools, { switchRepository } from "./tools";

// Read-only probes: no index lock, prompts, pagers, or color.
const ENV: Readonly<Record<string, string>> = {
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TERMINAL_PROMPT: "0",
  GH_PROMPT_DISABLED: "1",
  GH_NO_UPDATE_NOTIFIER: "1",
  NO_COLOR: "1",
  PAGER: "cat",
  JJ_EDITOR: "true",
};

export interface Result {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
}

export async function run(
  command: string,
  args: readonly string[],
  options: { readonly cwd?: string; readonly timeout?: number } = {},
): Promise<Result> {
  let child: ReturnType<typeof Bun.spawn>;
  try {
    child = Bun.spawn([command, ...args], {
      cwd: options.cwd,
      env: { ...process.env, ...ENV },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    // A missing program or working directory.
    return { code: 127, stdout: "", stderr: message(error) };
  }
  const timer = setTimeout(() => child.kill(), options.timeout ?? 20_000);
  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(child.stdout as ReadableStream<Uint8Array>).text(),
      new Response(child.stderr as ReadableStream<Uint8Array>).text(),
      child.exited,
    ]);
    return { code, stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function firstLine(output: string, fallback: string): string {
  return (
    output
      .split("\n")
      .map((line) => line.trim())
      .find(Boolean) ?? fallback
  );
}

function parseJson(output: string): unknown {
  try {
    return JSON.parse(output);
  } catch {
    return undefined;
  }
}

async function readText(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch {
    return undefined;
  }
}

/** The last `bytes` of a file, from its first complete line. */
async function readTail(
  file: string,
  bytes: number,
): Promise<string | undefined> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, "r");
    const { size } = await handle.stat();
    const start = Math.max(0, size - bytes);
    const buffer = Buffer.alloc(size - start);
    await handle.read(buffer, 0, buffer.length, start);
    const content = buffer.toString("utf8");
    return start > 0 ? content.slice(content.indexOf("\n") + 1) : content;
  } catch {
    return undefined;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as { code?: string }).code === "EPERM";
  }
}

function watchPath(target: string, onChange: () => void): () => void {
  try {
    const watcher = watch(target, { persistent: false }, () => onChange());
    watcher.on("error", () => watcher.close());
    return () => watcher.close();
  } catch {
    return () => undefined;
  }
}

async function lines(
  stream: ReadableStream<Uint8Array>,
  handle: (line: string) => void,
): Promise<void> {
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      for (
        let index = buffer.indexOf("\n");
        index >= 0;
        index = buffer.indexOf("\n")
      ) {
        handle(buffer.slice(0, index));
        buffer = buffer.slice(index + 1);
      }
    }
  } catch {
    // The follower was killed.
  } finally {
    reader.releaseLock();
  }
}

/** A hub's news: its state moved, or something a person should hear about. */
export type HubEvent =
  | { readonly type: "changed" }
  | { readonly type: "notice"; readonly notice: Notice };

export type Listener = (event: HubEvent) => void;

type Notify = (notice: Omit<Notice, "id">) => void;

/** A hub's listeners, and the `notify` its collectors call. */
function emitter() {
  const listeners = new Set<Listener>();
  const emit = (event: HubEvent) => {
    for (const listener of [...listeners])
      try {
        listener(event);
      } catch {
        // One location's failure is not another's.
      }
  };
  return {
    on(listener: Listener): () => void {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    changed: () => emit({ type: "changed" }),
    // One id for every location that hears it, so a front end shows it once.
    notify: ((notice) =>
      emit({
        type: "notice",
        notice: { ...notice, id: crypto.randomUUID() },
      })) as Notify,
  };
}

/**
 * A value a hub publishes, as `[get, set]` like a Solid signal, but without
 * Solid, which the server does not run. Setting it announces the change.
 */
function cell<T extends object>(
  initial: T,
  changed: () => void,
): [() => T, (next: T | ((previous: T) => T)) => void] {
  let value = initial;
  return [
    () => value,
    (next) => {
      // A section is a plain object, never a function.
      value =
        typeof next === "function" ? (next as (previous: T) => T)(value) : next;
      changed();
    },
  ];
}

interface Poller {
  /** Runs the task after `delay`, unless a run is already due sooner. */
  readonly poke: (delay?: number) => void;
  readonly stop: () => void;
}

/** Runs `task` one at a time; it returns the delay before its next run. */
function poller(task: () => Promise<number>): Poller {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let due = Number.POSITIVE_INFINITY;
  let busy = false;
  let again = false;
  let stopped = false;
  const schedule = (delay: number) => {
    if (stopped) return;
    const at = Date.now() + delay;
    if (timer !== undefined && due <= at) return;
    clearTimeout(timer);
    due = at;
    timer = setTimeout(() => void tick(), delay);
  };
  const tick = async () => {
    timer = undefined;
    due = Number.POSITIVE_INFINITY;
    if (stopped) return;
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    let next = 60_000;
    try {
      next = await task();
    } catch {
      next = 60_000;
    } finally {
      busy = false;
    }
    if (again) {
      again = false;
      schedule(0);
    } else {
      schedule(next);
    }
  };
  return {
    poke: (delay = 0) => schedule(delay),
    stop: () => {
      stopped = true;
      clearTimeout(timer);
    },
  };
}

// ---- Repository: version control, CI, and luvus tasks ----------------------

interface Repository {
  readonly kind: "jj" | "git" | "none";
  readonly root: string;
  readonly gitDir?: string;
  readonly commonDir?: string;
  readonly colocated: boolean;
  /** The checkout luvus files this repository's tasks under. */
  readonly project: string;
  readonly slug?: string;
  readonly ci: boolean;
  /** Directories whose changes mean the repository moved. */
  readonly watch: readonly string[];
}

/** The directory every JJ operation rewrites: the repository's operation heads. */
async function jjOperations(root: string): Promise<string> {
  // A secondary workspace's .jj/repo is a file naming the repository directory.
  const pointer = path.join(root, ".jj", "repo");
  const target = await readText(pointer);
  const repo =
    target === undefined
      ? pointer
      : path.resolve(path.join(root, ".jj"), target.trim());
  return path.join(repo, "op_heads", "heads");
}

async function inspect(directory: string): Promise<Repository> {
  const [jj, git] = await Promise.all([
    run(tools.jj, ["root", "--ignore-working-copy"], {
      cwd: directory,
      timeout: 5_000,
    }),
    run(
      tools.git,
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-dir",
        "--git-common-dir",
      ],
      {
        cwd: directory,
        timeout: 5_000,
      },
    ),
  ]);
  const jjRoot = jj.code === 0 ? jj.stdout.trim() || undefined : undefined;
  const [gitTop, gitDir, commonDir] =
    git.code === 0 ? git.stdout.trim().split("\n") : [];
  // A linked Git worktree inside a JJ checkout is not a JJ workspace: jj would
  // describe the checkout around it.
  const nested =
    jjRoot !== undefined &&
    gitTop !== undefined &&
    gitTop !== jjRoot &&
    gitTop.startsWith(jjRoot + path.sep);
  const kind =
    jjRoot !== undefined && !nested
      ? "jj"
      : gitTop !== undefined
        ? "git"
        : "none";
  const root = kind === "jj" ? jjRoot! : kind === "git" ? gitTop! : directory;
  // In a JJ workspace that is not colocated, Git's view belongs to another checkout.
  const colocated = kind === "jj" && gitTop === jjRoot;
  const useGit = kind === "git" || colocated;
  const [remotes, ci, operations] = await Promise.all([
    gitTop !== undefined
      ? run(tools.git, ["config", "--get-regexp", "^remote\\..*\\.url$"], {
          cwd: root,
          timeout: 5_000,
        })
      : kind === "jj"
        ? run(tools.jj, ["git", "remote", "list", "--ignore-working-copy"], {
            cwd: root,
            timeout: 5_000,
          })
        : undefined,
    kind === "jj"
      ? run(tools.jj, ["config", "get", "ci.enable", "--ignore-working-copy"], {
          cwd: root,
          timeout: 5_000,
        })
      : undefined,
    kind === "jj" ? jjOperations(root) : undefined,
  ]);
  return {
    kind,
    root,
    gitDir: useGit ? gitDir : undefined,
    commonDir: useGit ? commonDir : undefined,
    colocated,
    project: commonDir !== undefined ? M.projectRoot(commonDir) : root,
    slug:
      remotes?.code === 0
        ? M.githubRepository(M.parseRemotes(remotes.stdout))
        : undefined,
    ci: ci?.stdout.trim() === "true",
    watch: [
      useGit ? gitDir : undefined,
      useGit && commonDir !== gitDir ? commonDir : undefined,
      operations,
    ].filter((target): target is string => target !== undefined),
  };
}

async function readVcs(repository: Repository): Promise<M.VcsData> {
  const { root } = repository;
  if (repository.kind === "jj") {
    const [log, status] = await Promise.all([
      // Never snapshot: a status view must not write operations of its own.
      run(
        tools.jj,
        [
          "log",
          "--ignore-working-copy",
          "--no-graph",
          "--color",
          "never",
          "--limit",
          String(M.JJ_LIMIT),
          "-r",
          M.JJ_REVSET,
          "-T",
          M.JJ_TEMPLATE,
        ],
        { cwd: root },
      ),
      repository.colocated
        ? run(tools.git, ["status", "--porcelain=v2", "--branch"], {
            cwd: root,
          })
        : Promise.resolve(undefined),
    ]);
    if (log.code !== 0) throw new Error(firstLine(log.stderr, "jj log failed"));
    const jj = M.parseJjLog(log.stdout);
    if (!jj) throw new Error("jj log listed no working-copy commit");
    const git =
      status?.code === 0 ? M.parseGitStatus(status.stdout) : undefined;
    return {
      kind: "jj",
      root,
      jj,
      git,
      colocated: repository.colocated,
      ci: repository.ci,
    };
  }
  if (repository.kind === "git") {
    const status = await run(
      tools.git,
      ["status", "--porcelain=v2", "--branch"],
      { cwd: root },
    );
    if (status.code !== 0)
      throw new Error(firstLine(status.stderr, "git status failed"));
    const git = M.parseGitStatus(status.stdout);
    const upstream =
      git.upstream !== undefined && git.ahead > 0
        ? await run(
            tools.git,
            ["rev-parse", "--verify", "--quiet", "@{upstream}"],
            { cwd: root },
          )
        : undefined;
    return {
      kind: "git",
      root,
      git,
      upstreamOid: upstream?.code === 0 ? upstream.stdout.trim() : undefined,
      worktree: repository.gitDir !== repository.commonDir,
    };
  }
  return { kind: "none", root };
}

function vcsSignature(data: M.VcsData): string {
  return JSON.stringify([
    data.git?.oid,
    data.git?.branch,
    data.git?.upstream,
    data.git?.ahead,
    data.upstreamOid,
    data.jj?.change.commitId,
    data.jj?.bookmarks,
  ]);
}

/** The pushed commit whose checks describe this checkout, and what to call it. */
async function ciTarget(
  repository: Repository,
  data: M.VcsData,
): Promise<{ readonly sha?: string; readonly label: string }> {
  if (data.kind === "git" && data.git?.oid) {
    const git = data.git;
    if (git.ahead > 0 && data.upstreamOid)
      return {
        sha: data.upstreamOid,
        label: `${git.upstream} (HEAD ${git.ahead} ahead)`,
      };
    return { sha: git.oid, label: git.branch ?? "HEAD" };
  }
  if (data.kind === "jj") {
    const pushed = await run(
      tools.jj,
      [
        "log",
        "--ignore-working-copy",
        "--no-graph",
        "--color",
        "never",
        "--limit",
        "20",
        "-r",
        M.JJ_PUSHED_REVSET,
        "-T",
        M.JJ_PUSHED_TEMPLATE,
      ],
      { cwd: repository.root },
    );
    const found =
      pushed.code === 0 ? M.parseJjPushed(pushed.stdout) : undefined;
    return found
      ? { sha: found.commit, label: found.refs.join(", ") }
      : { label: "nothing pushed yet" };
  }
  return { label: "no commits" };
}

// ---- Actions on luvus objects -----------------------------------------------

/**
 * The actions running on this host, by project and object. They outlive the
 * hub that started them: a delivery runs for many minutes, longer than a view
 * may watch, and in its own process group, so it also outlives OpenCode.
 */
const taskRuns = new Map<string, M.RunningAction>();
const taskRunListeners = new Set<() => void>();
const runKey = (project: string, key: string) => `${project}\0${key}`;

function runningFor(project: string): Record<string, M.RunningAction> {
  const prefix = runKey(project, "");
  return Object.fromEntries(
    [...taskRuns]
      .filter(([key]) => key.startsWith(prefix))
      .map(([key, run]) => [key.slice(prefix.length), run]),
  );
}

function announceRuns() {
  for (const listener of [...taskRunListeners])
    try {
      listener();
    } catch {
      // One hub's failure is not another's.
    }
}

function installed(program: string): boolean {
  if (path.isAbsolute(program)) return existsSync(program);
  return (process.env.PATH ?? "")
    .split(path.delimiter)
    .some((dir) => dir !== "" && existsSync(path.join(dir, program)));
}

/** Where an action's output goes: a new file under the state directory. */
function actionLog(object: M.ObjectRef, action: string): string {
  const state = process.env.XDG_STATE_HOME || path.join(homedir(), ".local", "state");
  const dir = path.join(state, "jj-graph", "task-actions");
  mkdirSync(dir, { recursive: true });
  const at = new Date().toISOString().replace(/[:.]/g, "-");
  const name = M.basename(object.id).replace(/[^\w.-]/g, "_") || object.kind;
  return path.join(dir, `${object.kind}-${name}-${action}-${at}.log`);
}

/** What an action answers: its log while it runs in the background, or what it printed. */
export type ActResult = { readonly log: string } | { readonly output: string };

/**
 * Run an action on one of a project's luvus objects. One that shows its output
 * runs at once and answers it; any other starts in the background and answers
 * its log, and a notice says how it ended.
 */
async function runAction(
  project: string,
  target: M.Target,
  spec: M.ActionSpec,
  values: Readonly<Record<string, string>>,
  notify: Notify,
): Promise<ActResult> {
  const object = M.targetRef(target);
  const key = runKey(project, M.objectKey(object));
  if (taskRuns.has(key)) {
    const run = taskRuns.get(key)!;
    throw new Error(
      `It is already ${M.actionSpec(run.kind, run.action)?.busy ?? run.action}.`,
    );
  }
  const command = spec.command(target, values);
  const program = tools[command.program];
  if (!installed(program)) throw new Error(`${program} is not installed.`);
  const line = M.commandLine(command);
  if (spec.show) {
    const result = await run(program, command.args, {
      cwd: command.cwd,
      timeout: 15_000,
    });
    if (result.code !== 0)
      throw new Error(firstLine(result.stderr || result.stdout, `${line} failed`));
    return { output: M.shownOutput(result.stdout) };
  }
  const log = actionLog(object, spec.id);
  const out = openSync(log, "a");
  let child: ReturnType<typeof spawn>;
  try {
    writeSync(out, `$ ${line}\n# in ${command.cwd ?? process.cwd()}\n`);
    child = spawn(program, [...command.args], {
      cwd: command.cwd,
      env: { ...process.env, ...ENV },
      stdio: ["ignore", out, out],
      detached: true,
    });
  } finally {
    closeSync(out);
  }
  taskRuns.set(key, { kind: object.kind, action: spec.id, since: Date.now(), log });
  announceRuns();
  const title = object.id
    ? `${object.kind === "task" ? object.id : M.basename(object.id)} ${spec.label}`
    : spec.label;
  const finish = async (code: number | null, error?: string) => {
    if (!taskRuns.has(key)) return;
    taskRuns.delete(key);
    announceRuns();
    if (code === 0) {
      notify({ variant: "success", title: `${title} finished`, message: line });
      return;
    }
    // The last thing it said is usually why.
    const tail = (await readTail(log, 4_096)) ?? "";
    const last = tail
      .split("\n")
      .map((text) => text.trim())
      .filter(Boolean)
      .at(-1);
    notify({
      variant: "error",
      title: `${title} failed`,
      message: `${error ?? last ?? `exit ${code}`} · log ${log}`,
    });
  };
  child.once("error", (error) => void finish(null, message(error)));
  child.once("exit", (code) => void finish(code));
  child.unref();
  return { log };
}

export interface RepoHub {
  readonly state: () => RepoState;
  readonly on: (listener: Listener) => () => void;
  readonly refresh: (section?: "vcs" | "ci" | "tasks") => void;
  /** Act on one of the repository's luvus objects. Throws, saying why, when it does not apply. */
  readonly act: (
    object: M.ObjectRef,
    action: string,
    values: Readonly<Record<string, string>>,
  ) => Promise<ActResult>;
  readonly dispose: () => void;
}

function createRepoHub(directory: string): RepoHub {
  const { on, changed, notify } = emitter();
  const [vcs, setVcs] = cell<Section<M.VcsData>>({ loading: true }, changed);
  const [ci, setCi] = cell<Section<M.CiView>>({ loading: true }, changed);
  const [tasks, setTasks] = cell<Section<M.TaskView>>(
    { loading: true },
    changed,
  );
  const unwatch: Array<() => void> = [];
  let disposed = false;

  const ready = inspect(directory).then((repository) => {
    if (!disposed)
      for (const target of repository.watch)
        unwatch.push(watchPath(target, () => vcsPoller.poke(300)));
    return repository;
  });

  let signature = "";
  const vcsPoller = poller(async () => {
    const repository = await ready;
    try {
      const data = await readVcs(repository);
      setVcs({ data, loading: false, updated: Date.now() });
      const next = vcsSignature(data);
      if (next !== signature) {
        // A new commit or branch: its checks and task may differ.
        signature = next;
        ciPoller.poke(0);
        taskPoller.poke(0);
      }
    } catch (error) {
      setVcs((previous) => ({
        ...previous,
        loading: false,
        error: message(error),
      }));
    }
    return repository.kind === "none" ? 300_000 : 6_000;
  });

  let pulls: readonly M.PullRequest[] = [];
  let pullsFor = "";
  let pullsAt = 0;
  let lastTone: M.Tone | undefined;
  let lastGate: M.CheckState | undefined;
  const ciPoller = poller(async () => {
    const repository = await ready;
    const data = vcs().data;
    if (!data) return 2_000;
    const done = (view: M.CiView) =>
      setCi({ data: view, loading: false, updated: Date.now() });
    if (!repository.slug) {
      done({
        target:
          repository.kind === "none" ? "no repository" : "no GitHub remote",
        checks: [],
        pulls: [],
      });
      return 600_000;
    }
    const target = await ciTarget(repository, data);
    if (!target.sha) {
      done({
        slug: repository.slug,
        target: target.label,
        checks: [],
        pulls: [],
      });
      return 60_000;
    }
    const base = `repos/${repository.slug}/commits/${target.sha}`;
    const [runs, statuses] = await Promise.all([
      run(tools.gh, ["api", `${base}/check-runs?per_page=100`]),
      run(tools.gh, ["api", `${base}/status`]),
    ]);
    if (runs.code !== 0) {
      // GitHub has never seen a commit that was only pushed elsewhere.
      if (/No commit found|HTTP 422/i.test(runs.stderr)) {
        done({
          slug: repository.slug,
          sha: target.sha,
          target: `${target.label} (not on GitHub)`,
          checks: [],
          pulls: [],
        });
        return 120_000;
      }
      setCi((previous) => ({
        ...previous,
        loading: false,
        error: `gh: ${firstLine(runs.stderr, "request failed")}`,
      }));
      return /rate limit/i.test(runs.stderr) ? 600_000 : 120_000;
    }
    const checks = [
      ...M.parseCheckRuns(parseJson(runs.stdout)),
      ...(statuses.code === 0
        ? M.parseStatuses(parseJson(statuses.stdout))
        : []),
    ];
    if (pullsFor !== target.sha || Date.now() - pullsAt > 300_000) {
      const result = await run(tools.gh, ["api", `${base}/pulls`]);
      if (result.code === 0) pulls = M.parsePulls(parseJson(result.stdout));
      pullsFor = target.sha;
      pullsAt = Date.now();
    }
    const tone = M.summarizeChecks(checks).tone;
    const gate = M.gateState(checks);
    const where = `${repository.slug} · ${target.label}`;
    if (lastTone !== undefined && lastTone !== "error" && tone === "error")
      notify({
        variant: "error",
        title: "CI failed",
        message: `${where}: ${M.failingNames(checks)}`,
      });
    else if (lastGate === "running" && gate === "passed")
      notify({ variant: "success", title: "nixbot passed", message: where });
    lastTone = tone;
    lastGate = gate;
    done({
      slug: repository.slug,
      sha: target.sha,
      target: target.label,
      checks,
      pulls,
    });
    return checks.some((check) => check.state === "running") ? 20_000 : 120_000;
  });

  let statuses = new Map<string, string>();
  let tasksLoaded = false;
  const taskPoller = poller(async () => {
    const repository = await ready;
    if (repository.kind === "none") {
      setTasks({ loading: false });
      return 600_000;
    }
    // The board's other objects; each is optional, so a failure leaves it out.
    const [result, worktrees, leases, agents] = await Promise.all([
      run(tools.luvus, ["task", "list", "--json"], { timeout: 8_000 }),
      run(tools.luvus, ["worktree", "list", "--json"], {
        cwd: repository.project,
        timeout: 8_000,
      }),
      run(tools.luvus, ["lease", "list", "--json"], { timeout: 8_000 }),
      run(tools.luvus, ["agent", "list"], { timeout: 8_000 }),
    ]);
    const optional = <T>(answer: Result, parse: (input: unknown) => T) =>
      answer.code === 0 ? parse(parseJson(answer.stdout)) : undefined;
    if (result.code === 127) {
      // luvus is not installed: no Tasks section.
      setTasks({ loading: false });
      return 600_000;
    }
    if (result.code !== 0) {
      setTasks((previous) => ({
        ...previous,
        loading: false,
        error: `luvus: ${firstLine(result.stderr || result.stdout, "task list failed")}`,
      }));
      return 30_000;
    }
    const list = M.projectTasks(
      M.parseTasks(parseJson(result.stdout)),
      repository.project,
    );
    const current = M.currentTask(list, {
      root: repository.root,
      branch: vcs().data?.git?.branch,
    });
    if (tasksLoaded)
      for (const task of list) {
        const before = statuses.get(task.id);
        if (before === undefined || before === task.status) continue;
        if (task.status === "blocked")
          notify({
            variant: "warning",
            title: `Task ${task.id} blocked`,
            message: task.notes.at(-1) ?? task.title,
          });
        else if (task.status === "review")
          notify({
            variant: "info",
            title: `Task ${task.id} needs review`,
            message: task.title,
          });
      }
    statuses = new Map(list.map((task) => [task.id, task.status]));
    tasksLoaded = true;
    setTasks({
      data: {
        tasks: list,
        current,
        root: repository.project,
        worktrees: optional(worktrees, M.parseWorktrees),
        leases: optional(leases, M.parseLeases),
        agents: optional(agents, (input) =>
          M.projectAgents(M.parseAgents(input), repository.project),
        ),
        ship: installed(tools.luvusShip),
        running: runningFor(repository.project),
      },
      loading: false,
      updated: Date.now(),
    });
    // Watch a running action's task closely: it moves on the board as it goes.
    return Object.keys(runningFor(repository.project)).length > 0
      ? 3_000
      : 10_000;
  });

  // A task action started or ended, here or from another directory's view.
  const onRuns = () => {
    void ready.then((repository) => {
      if (disposed) return;
      setTasks((previous) =>
        previous.data
          ? {
              ...previous,
              data: { ...previous.data, running: runningFor(repository.project) },
            }
          : previous,
      );
      taskPoller.poke(0);
    });
  };
  taskRunListeners.add(onRuns);

  // The request names an object; act only on what the board holds now, and
  // only as the board allows, whatever the view that asked last saw.
  const act: RepoHub["act"] = async (object, action, values) => {
    const repository = await ready;
    const spec = M.actionSpec(object.kind, action);
    if (!spec) throw new Error(`There is no ${object.kind} action ${action}.`);
    const data = tasks().data;
    const target = data && M.findTarget(data, object);
    if (!target)
      throw new Error(`${object.id || object.kind} is not on this repository's board.`);
    if (!spec.available(target, { ship: data?.ship }))
      throw new Error(
        target.kind === "task"
          ? `${spec.label} does not apply to ${target.task.id} while it is ${target.task.status}.`
          : `${spec.label} does not apply to it now.`,
      );
    const cleaned = M.cleanValues(values);
    const problem = M.checkValues(spec, cleaned);
    if (problem) throw new Error(problem);
    const result = await runAction(repository.project, target, spec, cleaned, notify);
    if (!spec.show) taskPoller.poke(1_000);
    return result;
  };

  vcsPoller.poke(0);
  taskPoller.poke(0);

  return {
    state: () => ({ vcs: vcs(), ci: ci(), tasks: tasks() }),
    on,
    refresh(section) {
      if (section === undefined || section === "vcs") vcsPoller.poke(0);
      if (section === undefined || section === "ci") ciPoller.poke(0);
      if (section === undefined || section === "tasks") taskPoller.poke(0);
    },
    act,
    dispose() {
      disposed = true;
      taskRunListeners.delete(onRuns);
      vcsPoller.stop();
      ciPoller.stop();
      taskPoller.stop();
      for (const close of unwatch.splice(0)) close();
    },
  };
}

// ---- Host: background jobs and the staged NixOS switch ----------------------

const SWITCH = "/var/lib/nixos-switch-main";

export interface HostHub {
  readonly state: () => HostState;
  readonly on: (listener: Listener) => () => void;
  readonly refresh: (section?: "jobs" | "deploy") => void;
  readonly dispose: () => void;
}

function parseFrame(line: string): M.Frame | undefined {
  if (!line.trim()) return undefined;
  const value = parseJson(line) as Partial<M.Frame> | undefined;
  return value &&
    typeof value.topic === "string" &&
    typeof value.id === "string"
    ? (value as M.Frame)
    : undefined;
}

/** What a job runs: `LOG.job.nuon`'s task, or the arguments a ci MCP job recorded. */
async function jobLabel(log: string): Promise<string | undefined> {
  const record = await readText(`${log}.job.nuon`);
  const task = record === undefined ? undefined : M.nuonField(record, "task");
  if (task) return task;
  if (path.basename(log) !== "log") return undefined;
  const meta = parseJson(
    (await readText(path.join(path.dirname(log), "meta.json"))) ?? "",
  ) as { args?: unknown } | undefined;
  return Array.isArray(meta?.args)
    ? ["ci", ...meta.args.map(String)].join(" ")
    : undefined;
}

/** A job's result file, for a job whose done frame never reached the store. */
async function jobResult(
  log: string,
): Promise<{ exit_code?: number; error?: string } | undefined> {
  const done = await readText(`${log}.done.nuon`);
  if (done !== undefined) {
    const exit = Number(M.nuonField(done, "exit_code"));
    return Number.isFinite(exit)
      ? { exit_code: exit, error: M.nuonField(done, "error") }
      : undefined;
  }
  if (path.basename(log) !== "log") return undefined;
  const exit = Number(
    (await readText(path.join(path.dirname(log), "exit")))?.trim(),
  );
  return Number.isFinite(exit) ? { exit_code: exit } : undefined;
}

function createHostHub(): HostHub {
  const { on, changed, notify } = emitter();
  const [jobs, setJobs] = cell<Section<readonly M.Job[]>>(
    { loading: true },
    changed,
  );
  const [claude, setClaude] = cell<Section<readonly M.Job[]>>(
    { loading: true },
    changed,
  );
  const [deploy, setDeploy] = cell<Section<M.DeployState>>(
    { loading: true },
    changed,
  );
  const known = new Map<string, M.Job>();
  const labelled = new Set<string>();
  // Jobs this hub saw running with a live owner: only their ends are news. A
  // backfilled job whose owner died long ago ended when it started, as far as
  // this view can tell.
  const seenAlive = new Set<string>();
  const cleanups: Array<() => void> = [];
  let stopped = false;
  let follower: ReturnType<typeof Bun.spawn> | undefined;
  let retryTimer: ReturnType<typeof setTimeout> | undefined;

  const publish = () =>
    setJobs({ data: [...known.values()], loading: false, updated: Date.now() });

  const failed = (job: M.Job) =>
    notify({
      variant: "error",
      title: `Job ${job.state === "lost" ? "lost" : "failed"}: ${job.label.slice(0, 60)}`,
      message: [
        job.state === "lost"
          ? "its owner exited without a result"
          : `exit ${job.exit ?? "?"}`,
        job.cwd ? M.basename(job.cwd) : undefined,
        job.error,
      ]
        .filter(Boolean)
        .join(" · "),
    });

  // Forget jobs long finished, so a long session does not accumulate them.
  const prune = () => {
    const horizon = Date.now() - 2 * M.RECENT;
    for (const [id, job] of known)
      if (
        job.state !== "running" &&
        (job.finished ?? job.started ?? 0) < horizon
      ) {
        known.delete(id);
        labelled.delete(id);
        seenAlive.delete(id);
      }
  };

  // When a job this hub never saw alive ended, for all it knows.
  const endedAt = (job: M.Job) =>
    seenAlive.has(job.id) ? Date.now() : (job.started ?? Date.now());

  // Name new jobs, follow running ones' progress reports, and notice a job
  // whose owner died without a result or whose done frame never arrived.
  const enrichPoller = poller(async () => {
    let live = false;
    for (const job of [...known.values()]) {
      let next = job;
      if (next.log && !labelled.has(next.id)) {
        labelled.add(next.id);
        const label = await jobLabel(next.log);
        if (label) next = { ...next, label };
      }
      if (next.state === "running") {
        const result = next.log ? await jobResult(next.log) : undefined;
        if (result) {
          next = M.finishJob(next, result, endedAt(next));
          if (next.state === "failed" && seenAlive.has(next.id)) failed(next);
        } else {
          const tail = next.log
            ? await readTail(`${next.log}.status.jsonl`, 16_384)
            : undefined;
          if (tail !== undefined)
            next = {
              ...next,
              phase: M.latestPhase(M.parseJsonLines<M.Report>(tail)),
            };
          // A ci MCP job's unit outlives the server that started it; its result file ends it.
          const owner =
            next.pid !== undefined && next.unit === undefined
              ? alive(next.pid)
              : undefined;
          const ancient =
            next.started !== undefined &&
            Date.now() - next.started > 24 * 60 * 60_000;
          if (owner === true && !ancient) seenAlive.add(next.id);
          else if (owner === false || ancient) {
            const observed = seenAlive.has(next.id);
            next = { ...next, state: "lost", finished: endedAt(next) };
            if (observed) failed(next);
          }
        }
      }
      if (next.state === "running") live = true;
      if (next !== job) known.set(job.id, next);
    }
    prune();
    publish();
    return live ? 3_000 : 30_000;
  });

  const store =
    process.env.XS_ADDR ??
    path.join(homedir(), ".local", "share", "cross.stream", "store");
  let backoff = 5_000;
  const retry = () => {
    if (stopped) return;
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => void follow(), backoff);
    backoff = Math.min(backoff * 2, 120_000);
  };
  // Backfill recent job frames, then follow new ones from the last seen.
  const follow = async (): Promise<void> => {
    if (stopped) return;
    const backfill = await run(
      tools.xs,
      ["cat", store, "--topic", "job.*", "--last", "400", "--with-timestamp"],
      { timeout: 15_000 },
    );
    if (stopped) return;
    if (backfill.code !== 0) {
      setJobs((previous) => ({
        ...previous,
        loading: false,
        error: `cross.stream: ${firstLine(backfill.stderr, "unavailable")}`,
      }));
      return retry();
    }
    let after: string | undefined;
    for (const line of backfill.stdout.split("\n")) {
      const frame = parseFrame(line);
      if (!frame) continue;
      M.applyFrame(known, frame);
      after = frame.id;
    }
    publish();
    enrichPoller.poke(0);
    try {
      follower = Bun.spawn(
        [
          tools.xs,
          "cat",
          store,
          "--topic",
          "job.*",
          "--follow",
          "--with-timestamp",
          ...(after ? ["--after", after] : ["--new"]),
        ],
        {
          env: { ...process.env, ...ENV },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "ignore",
        },
      );
    } catch (error) {
      setJobs((previous) => ({
        ...previous,
        loading: false,
        error: `cross.stream: ${message(error)}`,
      }));
      return retry();
    }
    backoff = 5_000;
    await lines(follower.stdout as ReadableStream<Uint8Array>, (line) => {
      const frame = parseFrame(line);
      const job = frame ? M.applyFrame(known, frame) : undefined;
      if (!job) return;
      // A job that starts while this hub follows the store is news when it ends.
      if (job.state === "running") seenAlive.add(job.id);
      if (job.state === "failed") failed(job);
      publish();
      enrichPoller.poke(job.state === "running" ? 200 : 0);
    });
    follower = undefined;
    retry();
  };

  const tasksDirectory = path.join(
    process.env.XDG_STATE_HOME ?? path.join(homedir(), ".local", "state"),
    "fieldnotes",
    "agent-tasks",
  );
  const claudePoller = poller(async () => {
    const names = await readdir(tasksDirectory).catch(() => undefined);
    if (names === undefined) {
      setClaude({ data: [], loading: false, updated: Date.now() });
      return 60_000;
    }
    const records = await Promise.all(
      names
        .filter((name) => name.endsWith(".json"))
        .map(async (name) =>
          parseJson((await readText(path.join(tasksDirectory, name))) ?? ""),
        ),
    );
    setClaude({
      data: M.claudeJobs(records),
      loading: false,
      updated: Date.now(),
    });
    return 5_000;
  });

  let lastDeploy: M.DeployState | undefined;
  const deployPoller = poller(async () => {
    const [status, generations, reverts] = await Promise.all([
      readTail(path.join(SWITCH, "status.jsonl"), 65_536),
      readTail(path.join(SWITCH, "generations.jsonl"), 16_384),
      readTail(path.join(SWITCH, "reverts.jsonl"), 16_384),
    ]);
    if (status === undefined && generations === undefined) {
      // Not a host that switches through nixos-switch-main.
      setDeploy({ loading: false });
      return 600_000;
    }
    const state: M.DeployState = {
      ...M.deployState(
        M.parseJsonLines<M.Report>(status ?? ""),
        M.parseJsonLines<M.Generation>(generations ?? ""),
        M.parseJsonLines<M.Revert>(reverts ?? ""),
        Date.now(),
      ),
      repository: switchRepository,
    };
    if (lastDeploy !== undefined) {
      if (
        state.revert?.id !== undefined &&
        state.revert.id !== lastDeploy.revert?.id
      )
        notify({
          variant: "error",
          title: `Switch reverted on ${state.revert.host ?? "this host"}`,
          message: `${state.revert.subject ?? state.revert.rev ?? ""} · ${state.revert.breached?.join(", ") ?? state.revert.phase ?? ""}`,
        });
      else if (lastDeploy.running && !state.running && state.last)
        notify({
          variant: state.last.state === "failed" ? "error" : "success",
          title:
            state.last.state === "failed" ? "Switch failed" : "Switch finished",
          message: state.last.msg ?? state.last.state ?? "",
        });
    }
    lastDeploy = state;
    setDeploy({ data: state, loading: false, updated: Date.now() });
    return state.running ? 3_000 : 15_000;
  });

  cleanups.push(watchPath(tasksDirectory, () => claudePoller.poke(200)));
  cleanups.push(watchPath(SWITCH, () => deployPoller.poke(200)));
  void follow();
  claudePoller.poke(0);
  deployPoller.poke(0);

  return {
    state: () => ({ jobs: jobs(), claude: claude(), deploy: deploy() }),
    on,
    refresh(section) {
      if (section === undefined || section === "jobs") {
        enrichPoller.poke(0);
        claudePoller.poke(0);
      }
      if (section === undefined || section === "deploy") deployPoller.poke(0);
    },
    dispose() {
      stopped = true;
      clearTimeout(retryTimer);
      follower?.kill();
      enrichPoller.stop();
      claudePoller.stop();
      deployPoller.stop();
      for (const close of cleanups.splice(0)) close();
    },
  };
}

// ---- Hubs ------------------------------------------------------------------

export interface Lease<T> {
  readonly hub: T;
  readonly release: () => void;
}

export interface Hubs {
  readonly repo: (directory: string) => Lease<RepoHub>;
  readonly host: () => Lease<HostHub>;
}

// A hub outlives its last watcher this long, so switching sessions does not restart it.
const LINGER = 30_000;

interface Entry<T> {
  readonly hub: T;
  refs: number;
  timer?: ReturnType<typeof setTimeout>;
}

function createHubs(): Hubs {
  const repos = new Map<string, Entry<RepoHub>>();
  let host: Entry<HostHub> | undefined;

  const lease = <T extends { dispose: () => void }>(
    entry: Entry<T>,
    drop: () => void,
  ): Lease<T> => {
    entry.refs++;
    clearTimeout(entry.timer);
    entry.timer = undefined;
    let released = false;
    return {
      hub: entry.hub,
      release: () => {
        if (released) return;
        released = true;
        entry.refs--;
        if (entry.refs === 0)
          entry.timer = setTimeout(() => {
            if (entry.refs > 0) return;
            entry.hub.dispose();
            drop();
          }, LINGER);
      },
    };
  };

  return {
    repo(directory) {
      let entry = repos.get(directory);
      if (!entry) {
        entry = { hub: createRepoHub(directory), refs: 0 };
        repos.set(directory, entry);
      }
      const current = entry;
      return lease(current, () => {
        if (repos.get(directory) === current) repos.delete(directory);
      });
    },
    host() {
      if (!host) host = { hub: createHostHub(), refs: 0 };
      const current = host;
      return lease(current, () => {
        if (host === current) host = undefined;
      });
    },
  };
}

// The server loads the plugin once per location; every location shares one
// registry, so the host's collectors run once however many directories are
// watched. It is keyed by this file's path: another version of the plugin
// lives at another store path and keeps its own.
const REGISTRY = Symbol.for(
  `dotfiles.workflow-status:${new URL(import.meta.url).pathname}`,
);

/** The server process's hubs. */
export function hubs(): Hubs {
  const global = globalThis as unknown as Record<symbol, Hubs | undefined>;
  return (global[REGISTRY] ??= createHubs());
}
