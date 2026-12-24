import { beforeEach, describe, expect, it } from "vitest";
import {
  clearRecoveryDrafts,
  readRecoveryDrafts,
  removeRecoveryDrafts,
  selectRecoverableDrafts,
  syncRecoveryDraftsForScope,
} from "@/services/draftRecovery";
import type { OpenTab } from "@/types/emde";

describe("Crash Draft Recovery Store", () => {
  beforeEach(() => {
    localStorage.clear();
  });

  it("persists dirty workspace and untitled tabs while preserving drafts from other workspaces", () => {
    const wsATabs: OpenTab[] = [
      {
        id: "docs/uart.md",
        relPath: "docs/uart.md",
        name: "uart.md",
        content: "# Edited UART",
        savedContent: "# Old UART",
        dirty: true,
      },
      {
        id: "docs/clean.md",
        relPath: "docs/clean.md",
        name: "clean.md",
        content: "# Clean",
        savedContent: "# Clean",
        dirty: false,
      },
      {
        id: "untitled:1",
        relPath: "未命名.md",
        name: "未命名.md",
        content: "草稿内容",
        savedContent: "",
        dirty: true,
        isUntitled: true,
      },
      {
        id: "untitled:2",
        relPath: "未命名-2.md",
        name: "未命名-2.md",
        content: "   ",
        savedContent: "",
        dirty: true,
        isUntitled: true,
      },
    ];

    syncRecoveryDraftsForScope(wsATabs, "D:/ws-a");
    let stored = readRecoveryDrafts();
    expect(stored.map((d) => d.id)).toEqual(["docs/uart.md", "untitled:1"]);

    // Switching to ws-b with no dirty tabs preserves ws-a's unrecovered draft
    syncRecoveryDraftsForScope([], "D:/ws-b");
    stored = readRecoveryDrafts();
    expect(stored.map((d) => `${d.workspaceRoot}:${d.id}`)).toEqual(["D:/ws-a:docs/uart.md"]);

    // Reopening ws-a surfaces ws-a's draft unless disk already matches it
    const loadedDifferent: OpenTab[] = [
      {
        id: "docs/uart.md",
        relPath: "docs/uart.md",
        name: "uart.md",
        content: "# Old UART",
        savedContent: "# Old UART",
        dirty: false,
      },
    ];
    const recoverable = selectRecoverableDrafts(stored, loadedDifferent, "D:/ws-a");
    expect(recoverable).toHaveLength(1);
    expect(recoverable[0].content).toBe("# Edited UART");

    const loadedSame: OpenTab[] = [
      {
        ...loadedDifferent[0],
        content: "# Edited UART",
        savedContent: "# Edited UART",
      },
    ];
    expect(selectRecoverableDrafts(stored, loadedSame, "D:/ws-a")).toEqual([]);

    removeRecoveryDrafts(recoverable);
    expect(readRecoveryDrafts()).toEqual([]);

    syncRecoveryDraftsForScope(wsATabs, "D:/ws-a");
    clearRecoveryDrafts();
    expect(readRecoveryDrafts()).toEqual([]);
  });
});
