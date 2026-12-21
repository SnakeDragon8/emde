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

export type RightPanelTab = "context" | "struct" | "references";

export interface ContextScrollMemory {
  savedScrollTop: number;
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
