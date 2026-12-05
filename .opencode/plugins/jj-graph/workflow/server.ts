// Server part of the workflow views, which jj-graph's server plugin
// (../index.ts) starts in every location, inside a jj repository or not. Each
// location serves one directory: while a front end watches the directory
// (the TUI's sidebar, footer, and panel, or the desktop app's panel and
// composer pill), it holds that directory's repository hub and the host's hub
// from collect.ts, and publishes their state through the `workflow-status` RPC
// (rpc.ts). A front end keeps watching by asking for the state (client.ts);
// once none has asked for a minute, the location lets the hubs go, and they
// stop shortly after their last watcher.
import type { Plugin } from "@opencode/plugin";
import {
  hubs,
  type HostHub,
  type HubEvent,
  type Lease,
  type RepoHub,
} from "./collect";
import type { ObjectKind } from "./core";
import { WorkflowStatus, type SectionID, type Snapshot } from "./rpc";

// Front ends ask at least every 20 seconds while they show the state.
const IDLE = 60_000;
// OpenCode events after which the repository may have moved.
const ACTIVITY = /^(session\.execution\.|shell\.exited|vcs\.)/;
// One `changed` event for a burst of changes.
const SETTLE = 250;

interface Watch {
  readonly repo: Lease<RepoHub>;
  readonly host: Lease<HostHub>;
  readonly stop: () => void;
}

/**
 * What JSON.stringify would send. OpenCode checks that an RPC answers JSON,
 * and the collectors leave a field they have no value for `undefined`, which
 * that check rejects (`rpc.invalid_output`).
 */
function plain(value: object): Record<string, unknown> {
  return JSON.parse(JSON.stringify(value)) as Record<string, unknown>;
}

type Ctx = Plugin.Context;

/** Serve the `workflow-status` RPC for the location; the result stops it. */
export async function setupWorkflow(ctx: Ctx): Promise<() => void> {
  {
    const directory = ctx.location.directory;
    // Versions from an earlier load never match this one's.
    const boot = crypto.randomUUID().slice(0, 8);
    let counter = 0;
    let version = `${boot}:0`;
    let watch: Watch | undefined;
    let idle: ReturnType<typeof setTimeout> | undefined;
    let settle: ReturnType<typeof setTimeout> | undefined;

    const registration = await ctx.rpc.register(WorkflowStatus, {
      state: async (input) => {
        const { since } = (input ?? {}) as { since?: string };
        const current = attach();
        if (since === version) return { version, unchanged: true };
        return plain(snapshot(current));
      },
      refresh: async (input) => {
        const { section } = (input ?? {}) as { section?: SectionID };
        const current = attach();
        if (section === undefined) {
          current.repo.hub.refresh();
          current.host.hub.refresh();
        } else if (section === "jobs" || section === "deploy")
          current.host.hub.refresh(section);
        else current.repo.hub.refresh(section);
        return {};
      },
      act: async (input, context) => {
        const { kind, id, action, values } = input as {
          kind: ObjectKind;
          id: string;
          action: string;
          values?: Record<string, string>;
        };
        try {
          return await attach().repo.hub.act({ kind, id }, action, values ?? {});
        } catch (error) {
          const reason = error instanceof Error ? error.message : String(error);
          return context.error("refused", reason, { reason });
        }
      },
    });

    function snapshot(current: Watch): Snapshot {
      return {
        version,
        directory,
        repo: current.repo.hub.state(),
        host: current.host.hub.state(),
      };
    }

    function announce(event: HubEvent) {
      if (event.type === "notice") {
        void registration.events
          .emit("notice", plain(event.notice))
          .catch(() => undefined);
        return;
      }
      version = `${boot}:${++counter}`;
      if (settle !== undefined) return;
      settle = setTimeout(() => {
        settle = undefined;
        void registration.events
          .emit("changed", { version })
          .catch(() => undefined);
      }, SETTLE);
    }

    // Watch on the first request; each request postpones letting go.
    function attach(): Watch {
      clearTimeout(idle);
      idle = setTimeout(detach, IDLE);
      if (watch) return watch;
      const registry = hubs();
      const repo = registry.repo(directory);
      const host = registry.host();
      const off = [repo.hub.on(announce), host.hub.on(announce)];
      const controller = new AbortController();
      void follow(repo.hub, controller.signal);
      watch = {
        repo,
        host,
        stop: () => {
          controller.abort();
          for (const unsubscribe of off) unsubscribe();
          repo.release();
          host.release();
        },
      };
      // The hubs may already hold state from another location's watch.
      announce({ type: "changed" });
      return watch;
    }

    function detach() {
      clearTimeout(idle);
      idle = undefined;
      watch?.stop();
      watch = undefined;
    }

    // Read version control again after OpenCode finishes a turn or a shell
    // here, or reports a change to the repository.
    async function follow(repo: RepoHub, signal: AbortSignal) {
      try {
        for await (const event of ctx.event.subscribe({ signal })) {
          if (!ACTIVITY.test(event.type)) continue;
          const at = (event as { location?: { directory?: string } }).location
            ?.directory;
          if (at !== undefined && at !== directory) continue;
          repo.refresh("vcs");
        }
      } catch {
        // Stopped watching, or the server is shutting down.
      }
    }

    return () => {
      clearTimeout(settle);
      detach();
    };
  }
}
