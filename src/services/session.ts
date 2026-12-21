import { markdownPath } from "./fileLanguage";
import type { OpenTab, TreeNode } from "@/types/emde";

export interface Session {
  root: string;
  tabs: { path: string; ratio: number }[];
  active: string | null;
}

export interface RecentFileItem {
  absPath: string;
  name: string;
  openedAt: number;
}

const key = "emde:sessions:v1";
const recentFilesKey = "emde:recentFiles:v1";
export const recentLimit = 8;
export const recentFilesLimit = 10;

export function readRecentFiles(): RecentFileItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(recentFilesKey) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const seen = new Set<string>();
    const out: RecentFileItem[] = [];
    for (const item of raw) {
      if (typeof item?.absPath !== "string" || !item.absPath) continue;
      const norm = item.absPath.replace(/\\/g, "/");
      const k = norm.toLowerCase();
      if (seen.has(k)) continue;
      seen.add(k);
      out.push({
        absPath: norm,
        name: typeof item.name === "string" && item.name ? item.name : norm.split("/").pop() || norm,
        openedAt: typeof item.openedAt === "number" ? item.openedAt : 0,
      });
      if (out.length >= recentFilesLimit) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function writeRecentFiles(items: RecentFileItem[]): void {
  try {
    localStorage.setItem(recentFilesKey, JSON.stringify(items.slice(0, recentFilesLimit)));
  } catch {
    // ignore storage failures
  }
}

export function pushRecentFile(items: RecentFileItem[], absPath: string): RecentFileItem[] {
  const norm = absPath.replace(/\\/g, "/");
  const keyLower = norm.toLowerCase();
  const name = norm.split("/").pop() || norm;
  const next = [
    { absPath: norm, name, openedAt: Date.now() },
    ...items.filter((x) => x.absPath.toLowerCase() !== keyLower),
  ].slice(0, recentFilesLimit);
  writeRecentFiles(next);
  return next;
}

export function readSessions(): Session[] {
  try {
    const data = JSON.parse(localStorage.getItem(key) ?? "[]");
    if (!Array.isArray(data)) return [];
    const sessions: Session[] = [];
    for (const item of data) {
      if (typeof item?.root !== "string" || !item.root || !Array.isArray(item.tabs) ||
          sessions.some(s => s.root === item.root)) continue;
      const paths = new Map<string, number>();
      for (const tab of item.tabs) {
        if (typeof tab?.path !== "string" || !tab.path) continue;
        paths.set(tab.path, Number.isFinite(tab.ratio) ? Math.max(0, Math.min(1, tab.ratio)) : 0);
      }
      sessions.push({ root: item.root, active: paths.has(item.active) ? item.active : null,
        tabs: Array.from(paths, ([path, ratio]) => ({ path, ratio })) });
      if (sessions.length === recentLimit) break;
    }
    return sessions;
  } catch {
    return [];
  }
}

export function writeSessions(sessions: Session[]) {
  try {
    localStorage.setItem(key, JSON.stringify(sessions));
  } catch {
    // Storage can be disabled in a WebView. Keep navigation available in memory.
  }
}

export async function restoreTabs(
  nodes: TreeNode[],
  session: Session | undefined,
  read: (path: string) => Promise<string>,
  preloaded?: Record<string, string>
) {
  const files = new Set<string>();
  function visit(list: TreeNode[]) {
    for (const node of list) {
      if (node.isDir) visit(node.children);
      else files.add(node.relPath);
    }
  }
  visit(nodes);

  const loadOne = async (path: string): Promise<OpenTab | null> => {
    if (!files.has(path)) return null;
    try {
      const content =
        preloaded && Object.prototype.hasOwnProperty.call(preloaded, path)
          ? preloaded[path]
          : await read(path);
      return {
        id: path,
        relPath: path,
        name: path.split("/").pop() || path,
        content,
        savedContent: content,
        dirty: false,
      };
    } catch {
      // A file may disappear between listing and reading.
      return null;
    }
  };

  const requested = (session?.tabs ?? []).filter((tab) => files.has(tab.path));
  const loaded = await Promise.all(requested.map((tab) => loadOne(tab.path)));
  const tabs: OpenTab[] = loaded.filter((t): t is OpenTab => t !== null);

  if (!tabs.length && session?.tabs.length !== 0) {
    const markdown = [...files].filter((path) => markdownPath.test(path));
    const readmeIdx = markdown.findIndex((path) => /^readme\.md$/i.test(path));
    if (readmeIdx > 0) markdown.unshift(...markdown.splice(readmeIdx, 1));
    for (const path of markdown) {
      const tab = await loadOne(path);
      if (tab) {
        tabs.push(tab);
        break;
      }
    }
  }
  const active = tabs.find((tab) => tab.id === session?.active)?.id ?? tabs[0]?.id ?? null;
  return { tabs, active };
}
