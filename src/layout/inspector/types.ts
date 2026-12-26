import type { MacroEvalResult, SymbolLocation } from "@/types/emde";

export interface ContextWindowEntry {
  location: SymbolLocation;
  macroEval: MacroEvalResult | null;
}

export interface ContextHistoryState {
  entries: ContextWindowEntry[];
  index: number;
  focusSeq?: number;
}

export type RightPanelTab = "context" | "struct" | "references" | "inspector";

export interface ContextScrollMemory {
  /** Scroll position saved ONLY when switching away from the `context` inspector tab
   *  (e.g. `源码上下文` -> `结构体布局`), keyed by exact `focusKey` so it can never
   *  override target-line centering when switching between history tabs. */
  tabReturnScroll: { focusKey: string; scrollTop: number } | null;
  lastFlashedFocusKey: string;
  prevRelPath: string;
}

export function buildContextFocusKey(
  entry: ContextWindowEntry,
  historyIndex: number,
  focusSeq?: number
): string {
  return `${entry.location.relPath}:${entry.location.startLine}:${entry.location.name}:${historyIndex}:${focusSeq ?? 0}`;
}
