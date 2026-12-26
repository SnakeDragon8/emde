import { NodeSelection, Plugin, PluginKey, type EditorState } from "prosemirror-state";
import type { Node as PMNode } from "prosemirror-model";
import { Decoration, DecorationSet, type EditorView } from "prosemirror-view";
import { emdeSchema } from "./schema";
import { writeClipboardSafe } from "@/utils/copyFeedback";
import { isSourceAnchorComment, parseSourceAnchorMeta } from "@/utils/anchorComment";

export type ChipKind =
  | "math_inline"
  | "math_block"
  | "image"
  | "frontmatter"
  | "diagram_embed"
  | "source_anchor";

export interface ChipSelectionState {
  kind: ChipKind;
  from: number;
  to: number;
  copied: boolean;
}

const chipSelectionKey = new PluginKey<ChipSelectionState | null>("emde-chip-selection");

const META_SET_CHIP = "emde-chip-set";
const META_MARK_COPIED = "emde-chip-copied";

function escapeHtmlAttr(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/"/g, "&quot;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

function nodeTypeToChipKind(node: PMNode): ChipKind | null {
  if (node.type === emdeSchema.nodes.math_inline) return "math_inline";
  if (node.type === emdeSchema.nodes.math_block) return "math_block";
  if (node.type === emdeSchema.nodes.image) return "image";
  if (node.type === emdeSchema.nodes.frontmatter) return "frontmatter";
  if (node.type === emdeSchema.nodes.diagram_embed) return "diagram_embed";
  if (
    node.type === emdeSchema.nodes.html_comment &&
    isSourceAnchorComment(String(node.attrs.content || ""))
  ) {
    return "source_anchor";
  }
  return null;
}

/**
 * Extracts readable plain text for any ProseMirror range, properly serializing
 * inline/block LaTeX and image atoms instead of dropping them as empty strings.
 */
export function extractPlainTextRange(doc: PMNode, from: number, to: number): string {
  return doc.textBetween(from, to, "\n", (leaf) => {
    if (leaf.type === emdeSchema.nodes.math_inline) {
      return `$${String(leaf.attrs.latex || "")}$`;
    }
    if (leaf.type === emdeSchema.nodes.math_block) {
      return `$$\n${String(leaf.attrs.latex || "")}\n$$`;
    }
    if (leaf.type === emdeSchema.nodes.image) {
      return `![${String(leaf.attrs.alt || "")}](${String(leaf.attrs.src || "")})`;
    }
    return "";
  });
}

export function getChipCopyText(doc: PMNode, chip: ChipSelectionState): string {
  const node = doc.nodeAt(chip.from);
  if (!node) return "";
  if (chip.kind === "math_inline") {
    return `$${String(node.attrs.latex || "")}$`;
  }
  if (chip.kind === "math_block") {
    return `$$\n${String(node.attrs.latex || "")}\n$$`;
  }
  if (chip.kind === "image") {
    return `![${String(node.attrs.alt || "")}](${String(node.attrs.src || "")})`;
  }
  if (chip.kind === "frontmatter") {
    return `---\n${String(node.attrs.content || "")}\n---`;
  }
  if (chip.kind === "diagram_embed") {
    return `![${String(node.attrs.alt || "")}](${String(node.attrs.src || "")})`;
  }
  if (chip.kind === "source_anchor") {
    const raw = String(node.attrs.content || "");
    const meta = parseSourceAnchorMeta(raw);
    if (meta) {
      return meta.locatorLabel ? `${meta.src} › ${meta.locatorLabel}` : meta.src;
    }
    return raw;
  }
  return "";
}

export function getChipSelection(state: EditorState): ChipSelectionState | null {
  return chipSelectionKey.getState(state) ?? null;
}

export function setChipSelection(view: EditorView, chip: ChipSelectionState | null): void {
  view.dispatch(view.state.tr.setMeta(META_SET_CHIP, chip));
}

export function clearChipSelection(view: EditorView): void {
  if (!getChipSelection(view.state)) return;
  view.dispatch(view.state.tr.setMeta(META_SET_CHIP, null));
}

export function markChipCopied(view: EditorView): void {
  const cur = getChipSelection(view.state);
  if (!cur) return;
  view.dispatch(view.state.tr.setMeta(META_MARK_COPIED, true));
}

/**
 * Selects the Class-B chip node at `pos` and transitions it directly into Stage 2
 * (`.emde-chip-selected.emde-chip-copied`) in one transaction.
 */
export function markNodeChipCopied(view: EditorView, pos: number): boolean {
  const node = view.state.doc.nodeAt(pos);
  if (!node) return false;
  const kind = nodeTypeToChipKind(node);
  if (!kind) return false;
  const from = pos;
  const to = pos + node.nodeSize;
  const tr = view.state.tr
    .setSelection(NodeSelection.create(view.state.doc, from))
    .setMeta(META_SET_CHIP, { kind, from, to, copied: true } satisfies ChipSelectionState);
  view.dispatch(tr);
  return true;
}

/**
 * Copies the active Class-B object/chip to clipboard, transitions it into
 * `.emde-chip-copied` (blue ring + calm fill), and notifies its NodeView (`emde-chip-copied`)
 * so any corner Copy button flashes the green checkmark identically to clicking Copy.
 */
export function copyActiveChip(view: EditorView, clipboardEvent?: ClipboardEvent): boolean {
  const chip = getChipSelection(view.state);
  if (!chip) return false;

  const plain = getChipCopyText(view.state.doc, chip);
  const node = view.state.doc.nodeAt(chip.from);
  let richHtml: string | null = null;
  if (chip.kind === "math_inline") {
    const latex = String(node?.attrs.latex || "");
    richHtml = `<span data-emde-math-inline="true" data-latex="${escapeHtmlAttr(latex)}">${escapeHtmlAttr(latex)}</span>`;
  } else if (chip.kind === "math_block") {
    const latex = String(node?.attrs.latex || "");
    richHtml = `<div data-emde-math-block="true" data-latex="${escapeHtmlAttr(latex)}">${escapeHtmlAttr(latex)}</div>`;
  }

  if (clipboardEvent?.clipboardData) {
    clipboardEvent.preventDefault();
    clipboardEvent.clipboardData.setData("text/plain", plain);
    if (richHtml) {
      clipboardEvent.clipboardData.setData("text/html", richHtml);
    }
  } else if (
    richHtml &&
    typeof ClipboardItem !== "undefined" &&
    typeof navigator !== "undefined" &&
    typeof navigator.clipboard?.write === "function"
  ) {
    void navigator.clipboard
      .write([
        new ClipboardItem({
          "text/plain": new Blob([plain], { type: "text/plain" }),
          "text/html": new Blob([richHtml], { type: "text/html" }),
        }),
      ])
      .catch(() => writeClipboardSafe(plain));
  } else {
    writeClipboardSafe(plain);
  }

  markChipCopied(view);
  const domNode = view.nodeDOM(chip.from) as HTMLElement | null;
  domNode?.dispatchEvent(new CustomEvent("emde-chip-copied"));
  return true;
}

/**
 * Selects the Class-B chip at `pos` and copies it through the exact same pipeline as
 * `Ctrl+C` and Right-click Copy (clipboard + blue copied fill + checkmark feedback).
 */
export function copyChipAtPos(view: EditorView, pos: number): boolean {
  if (!markNodeChipCopied(view, pos)) return false;
  return copyActiveChip(view);
}

/**
 * Unified Class-B Object/Chip Selection & Copy-Feedback Plugin:
 * Governs true non-text structured objects (`math_inline`, `math_block`, `image`, `frontmatter`, `diagram_embed`, `source_anchor`)
 * under one deterministic 2-stage state machine:
 *   1. Single-click -> `.emde-chip-selected` (crisp blue rounded ring, no fill)
 *   2. Copy (`Ctrl+C` or Right-click -> 复制) -> `.emde-chip-selected.emde-chip-copied` (blue ring + calm fill)
 *   3. Double-click -> enters that object's edit / deep-view mode
 * Inline code (`code` mark) belongs strictly to Class-A text flow so it is always directly editable.
 */
export function createChipSelectionPlugin(): Plugin<ChipSelectionState | null> {
  return new Plugin<ChipSelectionState | null>({
    key: chipSelectionKey,
    state: {
      init() {
        return null;
      },
      apply(tr, prev) {
        const explicit = tr.getMeta(META_SET_CHIP) as ChipSelectionState | null | undefined;
        if (explicit !== undefined) {
          return explicit;
        }

        if (tr.getMeta(META_MARK_COPIED)) {
          return prev ? { ...prev, copied: true } : null;
        }

        if (tr.docChanged) {
          return null;
        }

        if (tr.selection instanceof NodeSelection) {
          if (!tr.selectionSet) return prev;
          const kind = nodeTypeToChipKind(tr.selection.node);
          if (kind) {
            const from = tr.selection.from;
            const to = tr.selection.to;
            if (prev && prev.kind === kind && prev.from === from && prev.to === to) {
              return prev;
            }
            return { kind, from, to, copied: false };
          }
          return null;
        }

        if (tr.selectionSet) {
          return null;
        }

        return prev;
      },
    },
    view(editorView) {
      const syncChipAttr = () => {
        const hasChip = Boolean(chipSelectionKey.getState(editorView.state));
        if (hasChip) {
          editorView.dom.dataset.hasChipSelected = "1";
        } else if (editorView.dom.dataset.hasChipSelected) {
          delete editorView.dom.dataset.hasChipSelected;
        }
      };
      syncChipAttr();
      return {
        update() {
          syncChipAttr();
        },
        destroy() {
          delete editorView.dom.dataset.hasChipSelected;
        },
      };
    },
    props: {
      decorations(state) {
        const chip = chipSelectionKey.getState(state);
        if (!chip) return DecorationSet.empty;
        const cls = chip.copied ? "emde-chip-selected emde-chip-copied" : "emde-chip-selected";
        if (chip.from < chip.to && chip.to <= state.doc.content.size) {
          return DecorationSet.create(state.doc, [
            Decoration.node(chip.from, chip.to, { class: cls }),
          ]);
        }
        return DecorationSet.empty;
      },
      handleKeyDown(view, event) {
        const chip = getChipSelection(view.state);
        if (!chip) return false;
        const isMod = (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey;
        const key = event.key.toLowerCase();
        if (isMod && key === "c") {
          event.preventDefault();
          copyActiveChip(view);
          return true;
        }
        if (event.key === "Escape") {
          clearChipSelection(view);
          return false;
        }
        return false;
      },
      handleDOMEvents: {
        copy(view, event) {
          const chip = getChipSelection(view.state);
          if (!chip) return false;
          return copyActiveChip(view, event as ClipboardEvent);
        },
        cut(view, event) {
          if (!view.editable) return false;
          const chip = getChipSelection(view.state);
          if (!chip) return false;
          copyActiveChip(view, event as ClipboardEvent);
          view.dispatch(view.state.tr.delete(chip.from, chip.to));
          return true;
        },
      },
    },
  });
}
