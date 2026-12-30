import { toggleMark } from "prosemirror-commands";
import { NodeSelection, TextSelection } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import type { FindReferences } from "@/services/references";
import type {
  AnchorCheckResult,
  ContextMenuAction,
  ContextMenuEntry,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { toggleDriftDrawerForAnchor } from "@/codeblock/CodeBlockNodeView";
import { hideCtrlHoverPeek } from "@/codeblock/ctrlHoverPeek";
import {
  findNumberAtOffset,
  openFloatingBitCalculator,
  parseNumericLiteral,
  type ParsedNumber,
} from "@/codeblock/engineeringDashboard";
import { bridge } from "@/services/bridge";
import { isSourceAnchorComment, parseSourceAnchorMeta } from "@/utils/anchorComment";
import {
  buildChipContextMenu,
  buildProseContextMenu,
  buildReadOnlyProseContextMenu,
} from "@/utils/contextMenuBuilder";
import {
  pulseSelectionCopy,
  readClipboardSafe,
  writeClipboardSafe,
} from "@/utils/copyFeedback";
import {
  getMediaDarkOverride,
  makeMediaAdaptKey,
  resolveImageDarkMode,
  setMediaDarkOverride,
} from "@/utils/darkMediaAdapt";
import { isNativeDarkVariantActive } from "@/utils/themeImageVariants";
import { dismissAllPassivePopovers } from "@/utils/overlayBus";
import {
  copyActiveChip,
  extractPlainTextRange,
  getChipSelection,
} from "./chipSelectionPlugin";
import { inlineReference } from "./editorPlugins";
import { collectDocCodeSnippets, findProseNumericAtCoords } from "./inlineCodeNav";
import { claimInteractionFocus } from "./interactionBus";
import type { LinkPopoverState } from "./LinkPopover";
import {
  addColumnAfter,
  addColumnBefore,
  addRowAfter,
  addRowBefore,
  clearInlineFormatting,
  copySelectionAsHtml,
  copySelectionAsMarkdown,
  copySelectionAsPlainText,
  copySelectionSimplified,
  deleteColumn,
  deleteRow,
  deleteTable,
  formatCurrentTable,
  insertDocumentBlock,
  insertParagraphRelative,
  inspectProseContext,
  moveTableColumn,
  moveTableRow,
  pastePlainTextIntoView,
  serializeCurrentTableMarkdown,
  setHeadingLevel,
  setParagraphBlock,
  toggleBlockquote,
  toggleListKind,
} from "./pmCommands";
import { emdeSchema } from "./schema";

export function findChipNodePos(v: EditorView, atomEl: HTMLElement): number | undefined {
  const rawPos = v.posAtDOM(atomEl, 0);
  return [rawPos, rawPos - 1].find((p) => {
    if (p < 0 || p >= v.state.doc.content.size) return false;
    const n = v.state.doc.nodeAt(p);
    return Boolean(
      n &&
        (n.type === emdeSchema.nodes.math_inline ||
          n.type === emdeSchema.nodes.math_block ||
          n.type === emdeSchema.nodes.image ||
          n.type === emdeSchema.nodes.frontmatter ||
          (n.type === emdeSchema.nodes.html_comment &&
            isSourceAnchorComment(String(n.attrs.content || ""))))
    );
  });
}

export function openProseBitCalculator(opts: {
  view: EditorView;
  host: HTMLElement;
  getDocKey: () => string;
  parsed: ParsedNumber;
  range: { from: number; to: number } | null;
  pointer: { x: number; y: number };
  fallbackEl?: HTMLElement | null;
}): void {
  const { view, host, getDocKey, parsed, range, pointer, fallbackEl } = opts;
  const getBox = () => {
    if (range) {
      try {
        const lb = view.coordsAtPos(range.from);
        const rb = view.coordsAtPos(range.to);
        return {
          left: Math.min(lb.left, rb.left),
          right: Math.max(lb.right, rb.right),
          top: Math.min(lb.top, rb.top),
          bottom: Math.max(lb.bottom, rb.bottom),
        };
      } catch {
        // fall through
      }
    }
    if (fallbackEl) {
      const r = fallbackEl.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    }
    return null;
  };
  const anchorBox = getBox() ?? {
    left: pointer.x - 16,
    right: pointer.x + 16,
    top: pointer.y - 8,
    bottom: pointer.y + 8,
  };
  hideCtrlHoverPeek();
  openFloatingBitCalculator({
    parsed,
    anchorBox,
    pointer,
    getDocKey,
    scrollContainer: host.closest(".emde-document-scroll, .emde-ctx-md-rendered"),
    getAnchorBox: getBox,
    onPulseCopy: () => {
      pulseSelectionCopy(host.querySelector(".emde-pm-selection-layer"));
    },
  });
}

export interface ProseContextMenuDeps {
  host: HTMLElement;
  surfaceId: string;
  readOnly: boolean;
  getDocKey: () => string;
  getTheme: () => ThemeMode;
  getViewMode: () => ViewMode;
  getAnchorChecks: () => AnchorCheckResult[];
  onInspectSourceAnchor: (raw: string) => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
  onOpenLightbox?: (src: string, alt: string, rawSrc?: string, adaptKey?: string) => void;
  onOpenLink?: (href: string) => void;
  onPickImage?: () => void;
  onAnnotateImage?: (pos: number, rawSrc: string, alt: string) => void;
  onTrackSymbol?: (symbolName: string, contextCode?: string) => void;
  onFindReferences: FindReferences;
  onOpenLinkPopover: (state: LinkPopoverState) => void;
}

export function handleProseContextMenu(
  v: EditorView,
  event: MouseEvent,
  deps: ProseContextMenuDeps
): boolean {
  const target = event.target as HTMLElement;
  if (
    target.closest(
      ".emde-codeblock-wrapper, .emde-diagram-embed, .emde-math-edit-wrap, .emde-fm-editor, textarea, input"
    )
  ) {
    return false;
  }
  event.preventDefault();
  claimInteractionFocus(deps.surfaceId);
  dismissAllPassivePopovers();

  // 1. Focus Class-B Object/Chip (math, image, frontmatter, source anchor) or <hr>, or move
  // collapsed selection to the right-clicked block so context menus ALWAYS match the clicked target!
  const initSel = v.state.selection;
  const hasInitialRange = !initSel.empty && !(initSel instanceof NodeSelection);
  if (!hasInitialRange) {
    const atomEl = target.closest(
      ".emde-math-inline, .emde-math-block, img.emde-inline-image, .emde-fm-bar, .emde-src-anchor"
    ) as HTMLElement | null;
    if (atomEl && !atomEl.classList.contains("is-editing")) {
      try {
        const nodePos = findChipNodePos(v, atomEl);
        if (nodePos !== undefined) {
          const curChip = getChipSelection(v.state);
          if (!curChip || curChip.from !== nodePos) {
            v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, nodePos)));
          }
        }
      } catch {
        // Ignore unresolvable DOM positions
      }
    } else if (!deps.readOnly) {
      const hrEl = target.closest("hr") as HTMLElement | null;
      if (hrEl) {
        try {
          const rawPos = v.posAtDOM(hrEl, 0);
          const hrPos = [rawPos, rawPos - 1].find(
            (p) =>
              p >= 0 &&
              p < v.state.doc.content.size &&
              v.state.doc.nodeAt(p)?.type === emdeSchema.nodes.horizontal_rule
          );
          if (hrPos !== undefined) {
            v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, hrPos)));
          }
        } catch {
          // ignore
        }
      } else {
        const hit = v.posAtCoords({ left: event.clientX, top: event.clientY });
        if (hit && hit.pos >= 0 && hit.pos <= v.state.doc.content.size) {
          try {
            const nextSel = TextSelection.near(v.state.doc.resolve(hit.pos));
            if (nextSel.from !== v.state.selection.from || nextSel.to !== v.state.selection.to) {
              v.dispatch(v.state.tr.setSelection(nextSel));
            }
          } catch {
            // ignore
          }
        }
      }
    }
  } else if (!deps.readOnly) {
    // If the user has an existing range selection but right-clicked OUTSIDE that selection,
    // relocate cursor cleanly to the right-clicked block (just like Typora).
    const hit = v.posAtCoords({ left: event.clientX, top: event.clientY });
    if (hit && (hit.pos < initSel.from || hit.pos > initSel.to)) {
      const hrEl = target.closest("hr") as HTMLElement | null;
      if (hrEl) {
        try {
          const rawPos = v.posAtDOM(hrEl, 0);
          const hrPos = [rawPos, rawPos - 1].find(
            (p) =>
              p >= 0 &&
              p < v.state.doc.content.size &&
              v.state.doc.nodeAt(p)?.type === emdeSchema.nodes.horizontal_rule
          );
          if (hrPos !== undefined) {
            v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, hrPos)));
          }
        } catch {
          // ignore
        }
      } else {
        try {
          v.dispatch(v.state.tr.setSelection(TextSelection.near(v.state.doc.resolve(hit.pos))));
        } catch {
          // ignore
        }
      }
    }
  }

  const { selection, doc } = v.state;
  const activeChip = getChipSelection(v.state);
  const hasRangeSel = !selection.empty && !(selection instanceof NodeSelection);

  // Class-B Object/Chip Context Menu (unified across math, image, frontmatter, source anchor)
  if (activeChip && !hasRangeSel) {
    const chipNode = doc.nodeAt(activeChip.from);
    const editLabel =
      activeChip.kind === "image"
        ? "预览"
        : activeChip.kind === "source_anchor"
        ? "在侧栏查看"
        : "编辑";

    const extras: ContextMenuAction[] = [];
    if (activeChip.kind === "image" && chipNode) {
      const imgSrc = String(chipNode.attrs.src || "");
      if (imgSrc) {
        if (!deps.readOnly && deps.onAnnotateImage) {
          const imgAlt = String(chipNode.attrs.alt || "");
          const chipFrom = activeChip.from;
          extras.push({
            id: "chip-image-annotate",
            label: "分层标注",
            run: () => {
              deps.onAnnotateImage?.(chipFrom, imgSrc, imgAlt);
            },
          });
        }
        if (deps.getTheme() === "dark") {
          const resolved = bridge.resolveAssetUrl(deps.getDocKey(), imgSrc);
          const adaptKey = makeMediaAdaptKey(deps.getDocKey(), `img:${imgSrc}`);
          const hasNativeDark = isNativeDarkVariantActive(adaptKey);
          const mode = resolveImageDarkMode(
            imgSrc,
            resolved,
            getMediaDarkOverride(adaptKey),
            hasNativeDark
          );
          extras.push({
            id: "chip-image-dark-adapt",
            label: mode === "invert" ? "显示原色" : "暗色适配",
            run: () => {
              setMediaDarkOverride(adaptKey, mode === "invert" ? "original" : "invert");
            },
          });
        }
        extras.push({
          id: "chip-copy-img-src",
          label: "复制路径",
          run: () => {
            writeClipboardSafe(imgSrc);
            v.focus();
          },
        });
      }
    }
    if (activeChip.kind === "source_anchor" && chipNode && !deps.readOnly) {
      const rawComment = String(chipNode.attrs.content || "");
      const meta = parseSourceAnchorMeta(rawComment);
      const isDrifted = Boolean(
        meta &&
          deps
            .getAnchorChecks()
            .some(
              (a) =>
                a.src === meta.src &&
                a.locatorLabel === meta.locatorLabel &&
                a.status === "drifted"
            )
      );
      if (meta && isDrifted) {
        extras.push({
          id: "chip-anchor-diff",
          label: "对比漂移",
          run: () => {
            toggleDriftDrawerForAnchor(meta.src, meta.locatorLabel, v);
          },
        });
      }
      extras.push({
        id: "chip-anchor-edit",
        label: "编辑",
        run: () => {
          const domNode = v.nodeDOM(activeChip.from) as HTMLElement | null;
          domNode?.dispatchEvent(new CustomEvent("emde-open-edit"));
        },
      });
    }

    const canPrimaryAction =
      !deps.readOnly || activeChip.kind === "image" || activeChip.kind === "source_anchor";
    const chipItems = buildChipContextMenu({
      readOnly: deps.readOnly,
      copyLabel: "复制",
      editLabel,
      onCopy: () => {
        copyActiveChip(v);
        v.focus();
      },
      onCut: deps.readOnly
        ? undefined
        : () => {
            if (!v.editable) return;
            copyActiveChip(v);
            v.dispatch(v.state.tr.delete(activeChip.from, activeChip.to));
            v.focus();
          },
      onEdit: canPrimaryAction
        ? () => {
            if (activeChip.kind === "source_anchor" && chipNode) {
              deps.onInspectSourceAnchor(String(chipNode.attrs.content || ""));
              return;
            }
            if (activeChip.kind === "image" && chipNode) {
              const rawSrc = String(chipNode.attrs.src || "");
              if (rawSrc) {
                const domImg = v.nodeDOM(activeChip.from) as HTMLImageElement | null;
                const resolved =
                  domImg && domImg.tagName === "IMG" && domImg.src
                    ? domImg.src
                    : bridge.resolveAssetUrl(deps.getDocKey(), rawSrc);
                const adaptKey = makeMediaAdaptKey(deps.getDocKey(), `img:${rawSrc}`);
                deps.onOpenLightbox?.(resolved, String(chipNode.attrs.alt || ""), rawSrc, adaptKey);
              }
              return;
            }
            if (deps.readOnly || !v.editable) return;
            const domNode = v.nodeDOM(activeChip.from) as HTMLElement | null;
            domNode?.dispatchEvent(new CustomEvent("emde-open-edit"));
          }
        : undefined,
      onDelete: deps.readOnly
        ? undefined
        : () => {
            if (!v.editable) return;
            v.dispatch(v.state.tr.delete(activeChip.from, activeChip.to));
            v.focus();
          },
      extras,
    });

    deps.onOpenContextMenu(event.clientX, event.clientY, chipItems);
    return true;
  }

  // Class-A Text Stream Context Menu (Prose + Table)
  const selectedText = hasRangeSel
    ? extractPlainTextRange(doc, selection.from, selection.to)
    : "";

  let linkFrom = selection.from;
  let linkTo = selection.to;
  let existingHref: string | null = null;
  if (hasRangeSel) {
    doc.nodesBetween(selection.from, selection.to, (n) => {
      const lm = n.marks.find((m) => m.type === emdeSchema.marks.link);
      if (lm && !existingHref) existingHref = String(lm.attrs.href || "");
    });
  } else {
    const linkEl = target.closest("a") as HTMLAnchorElement | null;
    if (linkEl) {
      const coords = v.posAtCoords({ left: event.clientX, top: event.clientY });
      if (coords) {
        const $pos = doc.resolve(coords.pos);
        const parent = $pos.parent;
        if (parent.isTextblock) {
          const parentStart = $pos.start();
          const targetOff = $pos.parentOffset;
          let offset = 0;
          for (let i = 0; i < parent.childCount; i++) {
            const child = parent.child(i);
            const nextOff = offset + child.nodeSize;
            const lm = child.marks.find((m) => m.type === emdeSchema.marks.link);
            if (lm && targetOff >= offset && targetOff <= nextOff) {
              linkFrom = parentStart + offset;
              linkTo = parentStart + nextOff;
              existingHref = String(lm.attrs.href || "");
              break;
            }
            offset = nextOff;
          }
        }
      }
    }
  }

  const anchorLeft = event.clientX;
  const anchorTop = event.clientY + 6;
  const inlineRefQuery =
    deps.getViewMode() !== "write" && target.closest("code.emde-inline-code")
      ? (() => {
          const at = v.posAtCoords({ left: event.clientX, top: event.clientY });
          return at ? inlineReference(v, at.pos) : undefined;
        })()
      : undefined;

  const proseBitCalcTarget = (() => {
    if (deps.getViewMode() === "write") return null;
    if (hasRangeSel && selectedText.trim().length <= 64) {
      const parsedSel = parseNumericLiteral(selectedText.trim());
      if (parsedSel) {
        return { parsed: parsedSel, range: { from: selection.from, to: selection.to } };
      }
    }
    const clickCoords = { x: event.clientX, y: event.clientY };
    const codeTarget = target.closest("code.emde-inline-code") as HTMLElement | null;
    if (codeTarget) {
      const hit = v.posAtCoords({ left: clickCoords.x, top: clickCoords.y });
      if (hit) {
        try {
          const $p = v.state.doc.resolve(hit.pos);
          const after = $p.parent.childAfter($p.parentOffset);
          const ch = after.node?.marks.some((m) => m.type.name === "code")
            ? after
            : $p.parent.childBefore($p.parentOffset);
          if (ch.node?.marks.some((m) => m.type.name === "code")) {
            const cFrom = $p.start() + ch.offset;
            const numHit = findNumberAtOffset(ch.node.textContent, hit.pos - cFrom);
            if (numHit) {
              return {
                parsed: numHit.parsed,
                range: { from: cFrom + numHit.start, to: cFrom + numHit.end },
              };
            }
          }
        } catch {
          // ignore
        }
      }
    }
    return findProseNumericAtCoords(v, clickCoords);
  })();

  const openBitCalc = (
    parsed: ParsedNumber,
    range: { from: number; to: number } | null
  ) =>
    openProseBitCalculator({
      view: v,
      host: deps.host,
      getDocKey: deps.getDocKey,
      parsed,
      range,
      pointer: { x: event.clientX, y: event.clientY },
    });

  if (deps.readOnly) {
    const roItems = buildReadOnlyProseContextMenu({
      hasSelection: hasRangeSel,
      onCopy: () => {
        if (!hasRangeSel) return;
        writeClipboardSafe(selectedText);
        pulseSelectionCopy(deps.host.querySelector(".emde-pm-selection-layer"));
      },
      onSelectAll: () => {
        v.dispatch(
          v.state.tr.setSelection(
            TextSelection.create(v.state.doc, 1, Math.max(1, v.state.doc.content.size - 1))
          )
        );
      },
      trackSymbolLabel:
        inlineRefQuery && deps.onTrackSymbol ? `追踪符号 “${inlineRefQuery.symbol}”` : undefined,
      onTrackSymbol:
        inlineRefQuery && deps.onTrackSymbol
          ? () => deps.onTrackSymbol?.(inlineRefQuery.symbol, collectDocCodeSnippets(v))
          : undefined,
      onFindReferences: inlineRefQuery ? () => deps.onFindReferences(inlineRefQuery) : undefined,
      onOpenBitCalculator: proseBitCalcTarget
        ? () => openBitCalc(proseBitCalcTarget.parsed, proseBitCalcTarget.range)
        : undefined,
      onOpenLink: existingHref && deps.onOpenLink ? () => deps.onOpenLink?.(existingHref!) : undefined,
    });
    deps.onOpenContextMenu(event.clientX, event.clientY, roItems);
    return true;
  }

  const proseCtx = inspectProseContext(v.state);
  const onHr = proseCtx.block.kind === "horizontal_rule";
  const hrPos = proseCtx.block.kind === "horizontal_rule" ? proseCtx.block.pos : null;

  const deleteCurrentTarget = () => {
    if (hrPos !== null) {
      const hrNode = v.state.doc.nodeAt(hrPos);
      if (hrNode) {
        v.dispatch(v.state.tr.delete(hrPos, hrPos + hrNode.nodeSize).scrollIntoView());
      }
    } else if (hasRangeSel) {
      v.dispatch(v.state.tr.deleteSelection().scrollIntoView());
    }
    v.focus();
  };

  const items = buildProseContextMenu({
    context: proseCtx,
    existingLinkHref: existingHref,
    core: {
      canDelete: hasRangeSel || onHr,
      onCut: () => {
        if (onHr && hrPos !== null) {
          writeClipboardSafe("---\n");
          deleteCurrentTarget();
          return;
        }
        if (!hasRangeSel) return;
        writeClipboardSafe(selectedText);
        v.dispatch(v.state.tr.deleteSelection());
        v.focus();
      },
      onCopy: () => {
        if (onHr) {
          writeClipboardSafe("---\n");
          v.focus();
          return;
        }
        if (!hasRangeSel) return;
        writeClipboardSafe(selectedText);
        pulseSelectionCopy(deps.host.querySelector(".emde-pm-selection-layer"));
        v.focus();
      },
      onPaste: () => {
        void readClipboardSafe().then((clip) => {
          if (!clip) return;
          v.dispatch(v.state.tr.insertText(clip).scrollIntoView());
          v.focus();
        });
      },
      onDelete: deleteCurrentTarget,
    },
    copyPasteAs: {
      onCopyMarkdown: () => {
        copySelectionAsMarkdown(v, deps.host);
        v.focus();
      },
      onCopyHtml: () => {
        copySelectionAsHtml(v, deps.host);
        v.focus();
      },
      onCopySimplified: () => {
        copySelectionSimplified(v, deps.host);
        v.focus();
      },
      onCopyPlainText: () => {
        copySelectionAsPlainText(v, deps.host);
        v.focus();
      },
      onPastePlainText: () => {
        pastePlainTextIntoView(v);
      },
    },
    format: {
      onBold: () => {
        toggleMark(emdeSchema.marks.strong)(v.state, v.dispatch);
        v.focus();
      },
      onItalic: () => {
        toggleMark(emdeSchema.marks.em)(v.state, v.dispatch);
        v.focus();
      },
      onInlineCode: () => {
        toggleMark(emdeSchema.marks.code)(v.state, v.dispatch);
        v.focus();
      },
      onEditLink: () => {
        deps.onOpenLinkPopover({
          left: anchorLeft,
          top: anchorTop,
          from: linkFrom,
          to: linkTo,
          initialHref: existingHref || "",
          hasExistingLink: Boolean(existingHref),
        });
      },
      onOpenLink:
        existingHref && deps.onOpenLink ? () => deps.onOpenLink?.(existingHref!) : undefined,
      onRemoveLink: existingHref
        ? () => {
            v.dispatch(v.state.tr.removeMark(linkFrom, linkTo, emdeSchema.marks.link));
            v.focus();
          }
        : undefined,
      onStrike: () => {
        toggleMark(emdeSchema.marks.strike)(v.state, v.dispatch);
        v.focus();
      },
      onUnderline: () => {
        toggleMark(emdeSchema.marks.underline)(v.state, v.dispatch);
        v.focus();
      },
      onHighlight: () => {
        toggleMark(emdeSchema.marks.highlight)(v.state, v.dispatch);
        v.focus();
      },
      onSup: () => {
        toggleMark(emdeSchema.marks.sup)(v.state, v.dispatch);
        v.focus();
      },
      onSub: () => {
        toggleMark(emdeSchema.marks.sub)(v.state, v.dispatch);
        v.focus();
      },
      onClearFormat: () => {
        clearInlineFormatting(v.state, v.dispatch);
        v.focus();
      },
      onToggleQuote: () => {
        toggleBlockquote(v.state, v.dispatch);
        v.focus();
      },
      onToggleOrderedList: () => {
        toggleListKind("ordered")(v.state, v.dispatch);
        v.focus();
      },
      onToggleBulletList: () => {
        toggleListKind("bullet")(v.state, v.dispatch);
        v.focus();
      },
      onToggleTaskList: () => {
        toggleListKind("task")(v.state, v.dispatch);
        v.focus();
      },
      onSetHeading: (level) => {
        setHeadingLevel(level)(v.state, v.dispatch);
        v.focus();
      },
      onSetParagraph: () => {
        setParagraphBlock()(v.state, v.dispatch);
        v.focus();
      },
    },
    insert: {
      onInsertImage: () => {
        if (deps.onPickImage) {
          deps.onPickImage();
        } else {
          v.dispatch(v.state.tr.insertText("![图片]()").scrollIntoView());
          v.focus();
        }
      },
      onInsertBlock: (kind) => {
        insertDocumentBlock(kind, v);
      },
      onInsertParagraphAbove: () => {
        insertParagraphRelative("before")(v.state, v.dispatch);
        v.focus();
      },
      onInsertParagraphBelow: () => {
        insertParagraphRelative("after")(v.state, v.dispatch);
        v.focus();
      },
    },
    onDeleteHr: onHr ? deleteCurrentTarget : undefined,
    onInspectSymbol:
      inlineRefQuery && deps.onTrackSymbol
        ? () => {
            deps.onTrackSymbol?.(inlineRefQuery.symbol, collectDocCodeSnippets(v));
          }
        : undefined,
    onFindReferences: inlineRefQuery ? () => deps.onFindReferences(inlineRefQuery) : undefined,
    onOpenBitCalculator: proseBitCalcTarget
      ? () => openBitCalc(proseBitCalcTarget.parsed, proseBitCalcTarget.range)
      : undefined,
    table:
      proseCtx.block.kind === "table"
        ? {
            onAddRowBefore: () => {
              addRowBefore(v.state, v.dispatch);
              v.focus();
            },
            onAddRowAfter: () => {
              addRowAfter(v.state, v.dispatch);
              v.focus();
            },
            onAddColBefore: () => {
              addColumnBefore(v.state, v.dispatch);
              v.focus();
            },
            onAddColAfter: () => {
              addColumnAfter(v.state, v.dispatch);
              v.focus();
            },
            onMoveRowUp: () => {
              moveTableRow(-1)(v.state, v.dispatch);
              v.focus();
            },
            onMoveRowDown: () => {
              moveTableRow(1)(v.state, v.dispatch);
              v.focus();
            },
            onMoveColLeft: () => {
              moveTableColumn(-1)(v.state, v.dispatch);
              v.focus();
            },
            onMoveColRight: () => {
              moveTableColumn(1)(v.state, v.dispatch);
              v.focus();
            },
            onDeleteRow: () => {
              deleteRow(v.state, v.dispatch);
              v.focus();
            },
            onDeleteCol: () => {
              deleteColumn(v.state, v.dispatch);
              v.focus();
            },
            onCopyTable: () => {
              const md = serializeCurrentTableMarkdown(v.state);
              if (md) {
                writeClipboardSafe(md);
                pulseSelectionCopy(deps.host.querySelector(".emde-pm-selection-layer"));
              }
              v.focus();
            },
            onFormatTable: () => {
              formatCurrentTable(v.state, v.dispatch);
              v.focus();
            },
            onDeleteTable: () => {
              deleteTable(v.state, v.dispatch);
              v.focus();
            },
          }
        : null,
  });

  deps.onOpenContextMenu(event.clientX, event.clientY, items);
  return true;
}
