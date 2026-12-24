/**
 * Per-Tab Pinned Popover Store:
 * - Every pinned floating popover belongs strictly to the tab (`ownerTabKey`) where it was created.
 * - Switching to another tab inside EMDE hides pinned popovers from the previous tab (zero cross-tab bleed)
 *   and restores them intact (exact dragged coordinates + flipped bits) when switching back.
 * - Switching to another OS application (`!document.hasFocus()`) NEVER hides any popover.
 * - Closing a tab disposes all pinned popovers owned by that tab.
 */

import { dismissAllPassivePopovers } from "./overlayBus";

interface PinnedPopoverRecord {
  id: string;
  ownerDocPath: string;
  ownerTabKey: string;
  el: HTMLElement;
  dispose: () => void;
}

let activeTabKey = "";
const pinnedRecords = new Map<string, PinnedPopoverRecord>();
let nextId = 1;

export function getActiveTabPopoverKey(): string {
  return activeTabKey;
}

export function setActiveTabPopoverKey(tabKey: string): void {
  if (activeTabKey === tabKey) return;
  const hadPrevious = activeTabKey !== "";
  activeTabKey = tabKey;
  if (hadPrevious) {
    dismissAllPassivePopovers();
  }
  for (const rec of pinnedRecords.values()) {
    rec.el.style.display = rec.ownerTabKey === activeTabKey ? "" : "none";
  }
}

export function registerPinnedPopover(
  ownerDocPath: string,
  ownerTabKey: string,
  el: HTMLElement,
  onDispose: () => void
): { id: string; unregister: () => void } {
  const id = `pin-${nextId++}`;
  const rec: PinnedPopoverRecord = {
    id,
    ownerDocPath,
    ownerTabKey,
    el,
    dispose: () => {
      pinnedRecords.delete(id);
      onDispose();
    },
  };
  pinnedRecords.set(id, rec);
  el.style.display = ownerTabKey === activeTabKey ? "" : "none";
  return {
    id,
    unregister: () => {
      pinnedRecords.delete(id);
    },
  };
}

export function renamePinnedPopoversForTab(oldTabId: string, newTabId: string): void {
  if (!oldTabId || !newTabId || oldTabId === newTabId) return;
  const oldPrefix = `${oldTabId}::`;
  for (const rec of pinnedRecords.values()) {
    if (rec.ownerDocPath === oldTabId) {
      rec.ownerDocPath = newTabId;
      if (rec.ownerTabKey.startsWith(oldPrefix)) {
        rec.ownerTabKey = `${newTabId}::${rec.ownerTabKey.slice(oldPrefix.length)}`;
      }
      rec.el.style.display = rec.ownerTabKey === activeTabKey ? "" : "none";
    }
  }
}

export function disposePinnedPopoversForDoc(docPath: string): void {
  for (const rec of Array.from(pinnedRecords.values())) {
    if (rec.ownerDocPath === docPath) {
      rec.dispose();
    }
  }
}

export function disposeAllPinnedPopovers(): void {
  for (const rec of Array.from(pinnedRecords.values())) {
    rec.dispose();
  }
}
