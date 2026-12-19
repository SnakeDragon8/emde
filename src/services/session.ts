import { markdownPath } from "./fileLanguage";
import type { OpenTab, TreeNode } from "@/types/emde";

export interface Session {
  root: string;
  tabs: { path: string; ratio: number }[];
  active: string | null;
}

const key = "emde:sessions:v1";
export const recentLimit = 8;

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

export async function restoreTabs(nodes: TreeNode[], session: Session | undefined,
  read: (path: string) => Promise<string>) {
  const files = new Set<string>();
  function visit(list: TreeNode[]) {
    for (const node of list) {
      if (node.isDir) visit(node.children);
      else files.add(node.relPath);
    }
  }
  visit(nodes);
  const tabs: OpenTab[] = [];
  async function open(path: string) {
    if (!files.has(path)) return;
    try {
      const content = await read(path);
      tabs.push({ id: path, relPath: path, name: path.split("/").pop() || path,
        content, savedContent: content, dirty: false });
    } catch {
      // A file may disappear between listing and reading.
    }
  }
  for (const tab of session?.tabs ?? []) await open(tab.path);
  if (!tabs.length && session?.tabs.length !== 0) {
    const markdown = [...files].filter(path => markdownPath.test(path));
    const demo = markdown.findIndex(path => /(^|\/)uart_design\.md$/.test(path));
    if (demo > 0) markdown.unshift(...markdown.splice(demo, 1));
    for (const path of markdown) {
      await open(path);
      if (tabs.length) break;
    }
  }
  const active = tabs.find(tab => tab.id === session?.active)?.id ?? tabs[0]?.id ?? null;
  return { tabs, active };
}
