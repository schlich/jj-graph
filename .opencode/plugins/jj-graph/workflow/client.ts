// The front ends' side of the workflow-status RPC, shared by the TUI
// (../tui.tsx) and the desktop app (../desktop/gui.tsx). A front end watches
// each directory it shows: the watch asks the server part (../index.ts) for
// the directory's snapshot at once, again on each `changed` event, and at
// least every 20 seconds, which keeps the server's collectors running. A
// notice about a watched directory reaches the front end once, however many
// locations announce it.
import type { RpcClient } from "@opencode/client";
import { createSignal, type Accessor } from "solid-js";
import type * as M from "./model";
import type { Notice, SectionID, Snapshot, WorkflowStatus } from "./rpc";

// The server part lets a directory go after a minute without a request.
const HEARTBEAT = 20_000;
// A directory outlives its last view this long, so switching sessions does not refetch it.
const LINGER = 5_000;
// Notices already shown, remembered this many at a time.
const SEEN = 200;

export interface Watch {
  readonly snapshot: Accessor<Snapshot | undefined>;
  /** Why the last request failed; the snapshot is then the one before. */
  readonly error: Accessor<string | undefined>;
  /** Jobs the front end lists itself, from `ClientOptions.extra`. */
  readonly extra: Accessor<readonly M.Job[]>;
  /** Asks the server to read a section, or every section, again now. */
  readonly refresh: (section?: SectionID) => void;
  /**
   * Acts with the answers to its inputs: resolves to its log when it runs in
   * the background, or to what it printed when it shows its output, and
   * rejects with why not.
   */
  readonly act: (
    action: M.RowAction,
    values?: Readonly<Record<string, string>>,
  ) => Promise<ActResult>;
}

export type ActResult = { readonly log: string } | { readonly output: string };

export interface WatchLease {
  readonly watch: Watch;
  readonly release: () => void;
}

export interface WorkflowClient {
  /** Watches a directory until the lease is released. */
  readonly watch: (directory: string) => WatchLease;
  readonly dispose: () => void;
}

export interface ClientOptions {
  /** The RPC's client, read on every call: a desktop window's changes when its server restarts. */
  readonly rpc: () => RpcClient<typeof WorkflowStatus>;
  readonly notice: (notice: Notice) => void;
  /** Jobs the front end lists itself, such as OpenCode's own shells, fetched with each snapshot. */
  readonly extra?: (
    directory: string,
    signal: AbortSignal,
  ) => Promise<readonly M.Job[]>;
}

interface Entry {
  refs: number;
  version?: string;
  linger?: ReturnType<typeof setTimeout>;
  readonly watch: Watch;
  readonly fetch: () => void;
  readonly stop: () => void;
}

type Answer = Snapshot | { readonly version: string; readonly unchanged: true };

function message(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error)
    return String((error as { message: unknown }).message);
  return String(error);
}

export function createWorkflowClient(options: ClientOptions): WorkflowClient {
  const entries = new Map<string, Entry>();
  const seen = new Set<string>();
  let unsubscribe: (() => void) | undefined;

  // Events from every location arrive here; each names its directory.
  const subscribe = () => {
    if (unsubscribe) return;
    const rpc = options.rpc();
    const offChanged = rpc.events.on("changed", (event) => {
      const entry = entries.get(event.location.directory);
      const { version } = event.data as { version: string };
      if (entry && entry.version !== version) entry.fetch();
    });
    const offNotice = rpc.events.on("notice", (event) => {
      const notice = event.data as unknown as Notice;
      if (!entries.has(event.location.directory) || seen.has(notice.id)) return;
      seen.add(notice.id);
      if (seen.size > SEEN) seen.delete(seen.values().next().value!);
      options.notice(notice);
    });
    unsubscribe = () => {
      offChanged();
      offNotice();
    };
  };

  const create = (directory: string): Entry => {
    const [snapshot, setSnapshot] = createSignal<Snapshot>();
    const [error, setError] = createSignal<string>();
    const [extra, setExtra] = createSignal<readonly M.Job[]>([]);
    const controller = new AbortController();
    const location = { directory };
    let busy = false;
    let again = false;
    let stopped = false;

    // One request at a time; a request while one runs asks once more after.
    const fetch = () => {
      if (stopped) return;
      if (busy) {
        again = true;
        return;
      }
      busy = true;
      void (async () => {
        try {
          const [answer, jobs] = await Promise.all([
            options
              .rpc()
              .state(
                entry.version === undefined ? {} : { since: entry.version },
                { location, signal: controller.signal },
              ) as Promise<Answer>,
            options
              .extra?.(directory, controller.signal)
              .catch(() => undefined),
          ]);
          if (stopped) return;
          if (!("unchanged" in answer)) setSnapshot(answer);
          entry.version = answer.version;
          setError(undefined);
          if (jobs) setExtra(jobs);
        } catch (failure) {
          if (stopped) return;
          setError(message(failure));
          // The server may have restarted: ask for the whole state next time.
          entry.version = undefined;
        } finally {
          busy = false;
          if (again && !stopped) {
            again = false;
            fetch();
          }
        }
      })();
    };

    const timer = setInterval(fetch, HEARTBEAT);
    const entry: Entry = {
      refs: 0,
      fetch,
      watch: {
        snapshot,
        error,
        extra,
        refresh: (section) =>
          void options
            .rpc()
            .refresh(section === undefined ? {} : { section }, { location })
            .catch((failure: unknown) => setError(message(failure))),
        act: async (action, values = {}) => {
          try {
            const answer = (await options.rpc().act(
              {
                kind: action.object.kind,
                id: action.object.id,
                action: action.action,
                values: { ...values },
              },
              { location },
            )) as { log?: string; output?: string };
            fetch();
            return answer.output !== undefined
              ? { output: answer.output }
              : { log: answer.log ?? "" };
          } catch (failure) {
            // A refusal carries its reason in data.
            const data = (failure as { data?: { reason?: string } }).data;
            throw new Error(data?.reason ?? message(failure));
          }
        },
      },
      stop: () => {
        stopped = true;
        clearInterval(timer);
        controller.abort();
      },
    };
    return entry;
  };

  return {
    watch(directory) {
      subscribe();
      let entry = entries.get(directory);
      if (!entry) {
        entry = create(directory);
        entries.set(directory, entry);
        entry.fetch();
      }
      const current = entry;
      current.refs++;
      clearTimeout(current.linger);
      current.linger = undefined;
      let released = false;
      return {
        watch: current.watch,
        release: () => {
          if (released) return;
          released = true;
          current.refs--;
          if (current.refs > 0) return;
          current.linger = setTimeout(() => {
            if (current.refs > 0) return;
            current.stop();
            if (entries.get(directory) === current) entries.delete(directory);
          }, LINGER);
        },
      };
    },
    dispose() {
      unsubscribe?.();
      unsubscribe = undefined;
      for (const entry of entries.values()) {
        clearTimeout(entry.linger);
        entry.stop();
      }
      entries.clear();
    },
  };
}
