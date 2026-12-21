import { bridge, type WorkspaceBundle } from "./bridge";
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
    const promise = bridge.openWorkspaceBundle(primary.root, tabPaths, fallbackIfEmpty, true);
    // Attach silent catch so an invalid remembered path or pending CLI file launch doesn't trigger unhandledrejection.
    promise.catch(() => {});
    pendingPrefetch = { root: primary.root, promise };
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
