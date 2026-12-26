import type { EditorView } from "@codemirror/view";
import { bridge } from "@/services/bridge";
import { setInactiveRegionsEffect } from "./inactiveRegions";
import { syncMarkdownFences } from "./markdownFences";
import { isCLikeLang, syncTreeSitter } from "./treeSitterPlugin";

export interface SyncCodeSemanticsOptions {
  language: string;
  relPath?: string | null;
  peerCode?: string | null;
  docPath?: string | null;
  anchorSrc?: string | null;
  anchorStartLine?: number | null;
  allowClangd?: boolean;
  /** Whether inactive `#if`/`#ifdef`/`#if 0` regions should be computed. */
  showInactive: boolean;
  /** Whether to apply inactive-region CM decorations (default: true). */
  applyDecorations?: boolean;
  /** Whether to also run `syncTreeSitter` (default: true). */
  includeSyntax?: boolean;
  /** Optional output set updated with 1-based inactive line numbers (e.g. for print). */
  inactiveLinesOut?: Set<number>;
}

const refreshListeners = new Set<() => void>();

export function subscribeSemanticsRefresh(listener: () => void): () => void {
  refreshListeners.add(listener);
  return () => {
    refreshListeners.delete(listener);
  };
}

export function notifySemanticsRefresh(): void {
  for (const fn of refreshListeners) {
    fn();
  }
}

/**
 * Unified Tree-sitter syntax + `#if`/`#ifdef`/`#if 0` inactive-region semantic pipeline
 * shared across `.md` code blocks, standalone source file tabs, and the Right Inspector Context Window.
 */
export async function syncCodeSemantics(
  view: EditorView,
  isCurrent: () => boolean,
  opts: SyncCodeSemanticsOptions
): Promise<boolean> {
  const {
    language,
    relPath,
    peerCode,
    docPath,
    anchorSrc,
    anchorStartLine,
    allowClangd = false,
    showInactive,
    applyDecorations = true,
    includeSyntax = true,
    inactiveLinesOut,
  } = opts;

  const normLang = language.trim().toLowerCase();
  if (normLang === "md" || normLang === "markdown") {
    if (includeSyntax) {
      void syncMarkdownFences(view, isCurrent);
    }
    if (inactiveLinesOut && inactiveLinesOut.size > 0) {
      inactiveLinesOut.clear();
    }
    if (applyDecorations) {
      view.dispatch({ effects: setInactiveRegionsEffect.of([]) });
    }
    return false;
  }

  if (includeSyntax) {
    void syncTreeSitter(view, language, isCurrent, {
      anchorSrc: anchorSrc ?? undefined,
      anchorStartLine: anchorStartLine ?? undefined,
    });
  }

  if (!isCLikeLang(language)) {
    if (inactiveLinesOut && inactiveLinesOut.size > 0) {
      inactiveLinesOut.clear();
    }
    if (applyDecorations) {
      view.dispatch({ effects: setInactiveRegionsEffect.of([]) });
    }
    return false;
  }

  const doc = view.state.doc;
  const code = doc.toString();
  const hasPreprocessor = /^\s*#\s*if/m.test(code);

  if (!showInactive || !hasPreprocessor) {
    if (inactiveLinesOut && inactiveLinesOut.size > 0) {
      inactiveLinesOut.clear();
    }
    if (applyDecorations) {
      view.dispatch({ effects: setInactiveRegionsEffect.of([]) });
    }
    return false;
  }

  try {
    const result = await bridge.analyzeCodeSemantics(
      {
        code,
        peerCode: peerCode ?? undefined,
        docPath: docPath ?? undefined,
        language,
        relPath: relPath ?? undefined,
        anchorSrc: anchorSrc ?? undefined,
        allowClangd,
      },
      isCurrent
    );
    if (!isCurrent()) return false;
    const regions = result?.inactiveRegions ?? [];
    if (inactiveLinesOut) {
      inactiveLinesOut.clear();
      for (const { startLine, endLine } of regions) {
        for (let ln = startLine; ln <= endLine && ln <= doc.lines; ln++) {
          inactiveLinesOut.add(ln);
        }
      }
    }
    if (applyDecorations) {
      view.dispatch({ effects: setInactiveRegionsEffect.of(regions) });
    }
    return true;
  } catch {
    return false;
  }
}
