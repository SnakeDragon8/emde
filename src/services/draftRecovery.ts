import type { OpenTab } from "@/types/emde";

export interface DraftRecord {
  id: string;
  relPath: string;
  name: string;
  content: string;
  /** Optional legacy field kept only for reading pre-optimization records; omitted on write to halve localStorage footprint. */
  savedContent?: string;
  workspaceRoot: string | null;
  externalPath?: string;
  isUntitled?: boolean;
  updatedAt: number;
}

const DRAFTS_KEY = "emde:drafts:v1";
const MAX_DRAFTS = 12;
const MAX_SINGLE_DRAFT_CHARS = 512 * 1024;
const MAX_TOTAL_DRAFT_CHARS = 2 * 1024 * 1024;

export function readRecoveryDrafts(): DraftRecord[] {
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "[]");
    if (!Array.isArray(raw)) return [];
    const out: DraftRecord[] = [];
    const seen = new Set<string>();
    for (const item of raw) {
      if (
        typeof item?.id !== "string" ||
        !item.id ||
        typeof item?.relPath !== "string" ||
        typeof item?.name !== "string" ||
        typeof item?.content !== "string"
      ) {
        continue;
      }
      const key = `${item.workspaceRoot ?? ""}::${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        id: item.id,
        relPath: item.relPath,
        name: item.name,
        content: item.content,
        ...(typeof item.savedContent === "string" ? { savedContent: item.savedContent } : {}),
        workspaceRoot: typeof item.workspaceRoot === "string" ? item.workspaceRoot : null,
        externalPath: typeof item.externalPath === "string" ? item.externalPath : undefined,
        isUntitled: Boolean(item.isUntitled),
        updatedAt: typeof item.updatedAt === "number" ? item.updatedAt : 0,
      });
      if (out.length >= MAX_DRAFTS) break;
    }
    return out;
  } catch {
    return [];
  }
}

export function writeRecoveryDrafts(drafts: DraftRecord[]): void {
  try {
    if (drafts.length === 0) {
      localStorage.removeItem(DRAFTS_KEY);
      return;
    }
    const capped: DraftRecord[] = [];
    let totalChars = 0;
    for (const d of drafts) {
      if (capped.length >= MAX_DRAFTS) break;
      if (d.content.length > MAX_SINGLE_DRAFT_CHARS) continue;
      const est = d.content.length;
      if (totalChars + est > MAX_TOTAL_DRAFT_CHARS) continue;
      totalChars += est;
      // Strip any legacy `savedContent` before writing to avoid doubling localStorage size & JSON stringify cost
      const { savedContent: _unused, ...compact } = d;
      capped.push(compact);
    }
    if (capped.length === 0) {
      localStorage.removeItem(DRAFTS_KEY);
    } else {
      localStorage.setItem(DRAFTS_KEY, JSON.stringify(capped));
    }
  } catch {
    // Storage quota may be unavailable in restricted WebView profiles; never throw during editing.
  }
}

export function clearRecoveryDrafts(): void {
  try {
    localStorage.removeItem(DRAFTS_KEY);
  } catch {
    // ignore
  }
}

/**
 * Persists currently dirty tabs for the active scope while preserving drafts belonging
 * to other workspaces (so opening a different folder briefly never destroys an unrelated crash draft).
 */
export function syncRecoveryDraftsForScope(
  tabs: OpenTab[],
  workspaceRoot: string | null
): void {
  const existing = readRecoveryDrafts();
  const preservedOtherWorkspaces = existing.filter(
    (d) => !d.isUntitled && !d.externalPath && d.workspaceRoot !== workspaceRoot
  );
  const now = Date.now();
  const activeDrafts: DraftRecord[] = [];
  for (const t of tabs) {
    if (!t.dirty) continue;
    if (t.isUntitled && t.content.trim().length === 0) continue;
    if (t.content === t.savedContent) continue;
    activeDrafts.push({
      id: t.id,
      relPath: t.relPath,
      name: t.name,
      content: t.content,
      workspaceRoot: t.isUntitled || t.externalPath ? null : workspaceRoot,
      externalPath: t.externalPath,
      isUntitled: t.isUntitled,
      updatedAt: now,
    });
  }
  writeRecoveryDrafts([...activeDrafts, ...preservedOtherWorkspaces]);
}

/**
 * Selects crash-recovery drafts relevant to the current workspace/session,
 * skipping any draft whose content is already identical to the corresponding loaded tab on disk.
 */
export function selectRecoverableDrafts(
  drafts: DraftRecord[],
  loadedTabs: OpenTab[],
  workspaceRoot: string | null
): DraftRecord[] {
  return drafts.filter((d) => {
    const scopeMatches =
      Boolean(d.isUntitled) ||
      Boolean(d.externalPath) ||
      (workspaceRoot !== null && d.workspaceRoot === workspaceRoot);
    if (!scopeMatches) return false;
    if (d.isUntitled && d.content.trim().length === 0) return false;
    const match = loadedTabs.find((t) =>
      d.externalPath
        ? t.externalPath?.toLowerCase() === d.externalPath.toLowerCase()
        : !d.isUntitled && !t.externalPath && !t.isUntitled && t.relPath === d.relPath
    );
    if (match && match.content === d.content) return false;
    return true;
  });
}

/** Removes specific draft keys after the user recovers or discards them. */
export function removeRecoveryDrafts(toRemove: DraftRecord[]): void {
  if (toRemove.length === 0) return;
  const removeKeys = new Set(toRemove.map((d) => `${d.workspaceRoot ?? ""}::${d.id}`));
  const remaining = readRecoveryDrafts().filter(
    (d) => !removeKeys.has(`${d.workspaceRoot ?? ""}::${d.id}`)
  );
  writeRecoveryDrafts(remaining);
}
