import { bridge, isTauriRuntime, type WorkspaceBundle } from "./bridge";
import { readSessions } from "./session";

interface PrefetchedWorkspace {
  root: string;
  promise: Promise<WorkspaceBundle>;
}

let pendingPrefetch: PrefetchedWorkspace | null = null;

/**
 * Fires the single-roundtrip `open_workspace_bundle` IPC before React even mounts,
 * overlapping Rust disk discovery + tree listing + tab reads with JS module init & first render.
 */
export function prefetchInitialWorkspace(): void {
  if (typeof window === "undefined" || pendingPrefetch) return;
  const sessions = readSessions();
  const primary = sessions[0];
  if (primary) {
    const tabPaths = primary.tabs.map((t) => t.path);
    const fallbackIfEmpty = primary.tabs.length !== 0;
    const promise = bridge.openWorkspaceBundle(primary.root, tabPaths, fallbackIfEmpty);
    // Attach silent catch so an invalid remembered path doesn't trigger unhandledrejection before App consumes it.
    promise.catch(() => {});
    pendingPrefetch = { root: primary.root, promise };
    return;
  }
  if (!isTauriRuntime()) {
    const promise = bridge.openWorkspaceBundle("/demo-workspace", [], true);
    promise.catch(() => {});
    pendingPrefetch = { root: "/demo-workspace", promise };
  }
}

export function consumePrefetchedWorkspace(root: string): Promise<WorkspaceBundle> | null {
  if (pendingPrefetch && pendingPrefetch.root === root) {
    const promise = pendingPrefetch.promise;
    pendingPrefetch = null;
    return promise;
  }
  return null;
}
