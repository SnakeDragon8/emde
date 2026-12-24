import { NodeSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import type { InspectorSelection, ViewMode } from "@/types/emde";
import { clearOtherCodeBlockSelections } from "@/codeblock/CodeBlockNodeView";
import { hideCtrlHoverPeek, isCtrlNavActive } from "@/codeblock/ctrlHoverPeek";
import { handleProseMouseDown, type ClickCadenceState } from "./clickSelectionController";
import {
  collectDocCodeSnippets,
  findProseNumericAtCoords,
  type createInlineCodeNavController,
} from "./inlineCodeNav";
import { claimInteractionFocus } from "./interactionBus";
import { parseImageFragment } from "./markdownRoundtrip";
import { findChipNodePos, openProseBitCalculator } from "./pmContextMenu";
import { emdeSchema } from "./schema";

export interface ProseMouseDownDeps {
  host: HTMLElement;
  surfaceId: string;
  readOnly: boolean;
  inlineCodeNav: ReturnType<typeof createInlineCodeNavController>;
  clickState: ClickCadenceState;
  setPointerDown: (down: boolean) => void;
  setManualDragAnchor: (anchor: number | null) => void;
  getDocKey: () => string;
  getViewMode: () => ViewMode;
  onSelectInspector: (sel: InspectorSelection) => void;
  onOpenLink?: (href: string) => void;
  onInspectSourceAnchor: (raw: string) => void;
  onTrackSymbol?: (symbolName: string, contextCode?: string) => void;
}

export function handleProseEditorMouseDown(
  v: EditorView,
  event: MouseEvent,
  deps: ProseMouseDownDeps
): boolean {
  const target = event.target as HTMLElement;
  if (
    !target.closest(".emde-codeblock-wrapper") &&
    !target.closest(".emde-number-hover") &&
    !target.closest(".emde-context-menu")
  ) {
    claimInteractionFocus(deps.surfaceId);
    clearOtherCodeBlockSelections();
  }
  if (event.button === 0) {
    deps.setPointerDown(true);
    deps.setManualDragAnchor(null);
  }

  if (
    !target.closest(".emde-codeblock-wrapper") &&
    !target.closest(".emde-diagram-embed") &&
    !target.closest("img.emde-inline-image")
  ) {
    deps.onSelectInspector({ kind: "none" });
  }

  const taskLi = target.closest("li.emde-task-item") as HTMLElement | null;
  if (taskLi) {
    const rect = taskLi.getBoundingClientRect();
    if (event.clientX - rect.left <= 24) {
      const pos = v.posAtDOM(taskLi, 0);
      const $pos = v.state.doc.resolve(pos);
      for (let d = $pos.depth; d > 0; d--) {
        const n = $pos.node(d);
        if (
          !deps.readOnly &&
          n.type === emdeSchema.nodes.list_item &&
          typeof n.attrs.checked === "boolean"
        ) {
          const itemPos = $pos.before(d);
          const tr = v.state.tr.setNodeMarkup(itemPos, undefined, {
            ...n.attrs,
            checked: !n.attrs.checked,
          });
          v.dispatch(tr);
          event.preventDefault();
          return true;
        }
      }
    }
  }

  // Unified Ctrl+Click Navigation inside Prose (links + source anchors + inline code + prefixed numbers)
  // Active when physical Ctrl/Meta is held OR Sticky Ctrl exploration mode (double-tap Ctrl) is locked.
  if (event.button === 0 && isCtrlNavActive(event)) {
    const linkEl = target.closest("a[href]") as HTMLAnchorElement | null;
    if (linkEl && !target.closest(".emde-codeblock-wrapper, .emde-diagram-embed")) {
      const rawHref = linkEl.getAttribute("href") || "";
      if (rawHref && deps.onOpenLink) {
        event.preventDefault();
        event.stopPropagation();
        deps.setPointerDown(false);
        hideCtrlHoverPeek();
        deps.onOpenLink(rawHref);
        return true;
      }
    }

    if (deps.getViewMode() !== "write") {
      const srcAnchorEl = target.closest(".emde-src-anchor") as HTMLElement | null;
      if (srcAnchorEl) {
        try {
          const rawPos = v.posAtDOM(srcAnchorEl, 0);
          const nodePos = [rawPos, rawPos - 1].find((p) => {
            if (p < 0 || p >= v.state.doc.content.size) return false;
            const n = v.state.doc.nodeAt(p);
            return Boolean(n && n.type === emdeSchema.nodes.html_comment);
          });
          if (nodePos !== undefined) {
            const n = v.state.doc.nodeAt(nodePos);
            const raw = String(n?.attrs.content || "");
            if (raw) {
              event.preventDefault();
              event.stopPropagation();
              deps.setPointerDown(false);
              deps.onInspectSourceAnchor(raw);
              return true;
            }
          }
        } catch {
          // ignore
        }
      }

      const inlineCodeEl = target.closest("code.emde-inline-code") as HTMLElement | null;
      if (inlineCodeEl) {
        const clickCoords = { x: event.clientX, y: event.clientY };
        const cached = deps.inlineCodeNav.peekCached(inlineCodeEl, clickCoords);
        event.preventDefault();
        event.stopPropagation();
        deps.setPointerDown(false);
        if (cached === null) {
          return true;
        }
        void deps.inlineCodeNav.resolve(v, inlineCodeEl, clickCoords).then((result) => {
          if (!result) return;
          const { nav } = result;
          if (nav.kind === "anchor") {
            deps.onInspectSourceAnchor(nav.rawComment);
          } else if (nav.kind === "file") {
            deps.onInspectSourceAnchor(`<!-- emde:src="${nav.relPath}" lines="1-1" -->`);
          } else if (nav.kind === "symbol" && deps.onTrackSymbol) {
            deps.onTrackSymbol(nav.symbol, collectDocCodeSnippets(v));
          } else if (nav.kind === "number") {
            openProseBitCalculator({
              view: v,
              host: deps.host,
              getDocKey: deps.getDocKey,
              parsed: nav.parsed,
              range: result.range ?? null,
              pointer: clickCoords,
              fallbackEl: inlineCodeEl,
            });
          }
        });
        return true;
      }

      if (!target.closest(".emde-codeblock-wrapper")) {
        const clickCoords = { x: event.clientX, y: event.clientY };
        const proseNum = findProseNumericAtCoords(v, clickCoords);
        if (proseNum) {
          event.preventDefault();
          event.stopPropagation();
          deps.setPointerDown(false);
          openProseBitCalculator({
            view: v,
            host: deps.host,
            getDocKey: deps.getDocKey,
            parsed: proseNum.parsed,
            range: proseNum.range,
            pointer: clickCoords,
          });
          return true;
        }
      }
    }

    // Suppress ProseMirror's legacy Ctrl+Click block NodeSelection on headings/paragraphs/lists
    // (only when physical Ctrl/Meta is held; in Sticky Ctrl mode plain prose remains selectable).
    if (
      (event.ctrlKey || event.metaKey) &&
      !target.closest(
        ".emde-codeblock-wrapper, .emde-math-popover, .emde-fm-editor, textarea, input, a"
      )
    ) {
      event.preventDefault();
      deps.setPointerDown(false);
      return true;
    }
  }

  // Unified Class-B Atom click handler:
  // - Single-click (detail === 1) deterministically focuses & selects the atom (preventing stray carets on `:` / `,`).
  // - Double-click (detail >= 2) opens edit/preview (Math, Frontmatter & Source Anchor handle their own edit/inspect; Image Lightbox is handled by ProseMirrorEditor's `dblclick` listener).
  if (event.button === 0 && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
    const atomEl = target.closest(
      ".emde-math-inline, .emde-math-block, .emde-fm-bar, .emde-src-anchor, img.emde-inline-image"
    ) as HTMLElement | null;
    if (atomEl && !atomEl.classList.contains("is-editing")) {
      if (event.detail <= 1) {
        try {
          const nodePos = findChipNodePos(v, atomEl);
          if (nodePos !== undefined) {
            event.preventDefault();
            v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, nodePos)));
            if (atomEl.matches("img.emde-inline-image")) {
              const img = atomEl as HTMLImageElement;
              const rawSrc = img.getAttribute("data-raw-src") || img.getAttribute("src") || "";
              const route = parseImageFragment(rawSrc);
              if (route.kind === "annotation") {
                deps.onSelectInspector({
                  kind: "annotation",
                  pos: nodePos,
                  src: rawSrc,
                  annFile: route.annFile,
                });
              } else {
                deps.onSelectInspector({
                  kind: "image",
                  pos: nodePos,
                  alt: img.alt || "",
                  src: rawSrc,
                });
              }
            }
            v.focus();
            return true;
          }
        } catch {
          // Fall through to default ProseMirror handler
        }
      }
    }
  }

  // Unified, deterministic single / double / triple-click controller for prose text (including inline code)
  const clickRes = handleProseMouseDown(v, event, deps.clickState);
  if (clickRes.manualDragAnchor !== null) {
    deps.setManualDragAnchor(clickRes.manualDragAnchor);
  }
  return clickRes.handled;
}
