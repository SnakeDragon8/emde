import { referenceShortcut, type FindReferences } from "@/services/references";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import {
  EditorState,
  NodeSelection,
  Plugin,
  TextSelection,
} from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import {
  closeHistory,
  history,
  isHistoryTransaction,
  redo,
  redoNoScroll,
  undo,
  undoNoScroll,
} from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, toggleMark, setBlockType, wrapIn } from "prosemirror-commands";
import { splitListItem, liftListItem, sinkListItem } from "prosemirror-schema-list";
import {
  tableEditing,
  goToNextCell,
  addRowAfter,
  addColumnAfter,
  deleteRow,
  deleteColumn,
  deleteTable,
  isInTable,
} from "prosemirror-tables";
import type { Node as PMNode } from "prosemirror-model";
import type {
  AnchorCheckResult,
  ContextMenuAction,
  F8HighlightEntry,
  InspectorSelection,
  MacroEvalResult,
  OutlineItem,
  SymbolLocation,
  ThemeMode,
  ViewMode,
} from "@/types/emde";
import { emdeSchema } from "./schema";
import {
  parseMarkdownToDoc,
  serializeDocToMarkdown,
  serializeBlockFresh,
  type RoundtripContext,
} from "./markdownRoundtrip";
import { createImeGuardPlugin, isImeComposing } from "./imeGuard";
import { createSmartPastePlugin } from "./pasteHandler";
import {
  CodeBlockNodeView,
  broadcastAnchorChecksToCodeBlocks,
  broadcastF8Highlights,
  broadcastThemeToCodeBlocks,
  broadcastViewModeToCodeBlocks,
  clearOtherCodeBlockSelections,
  enterCodeBlockFromProse,
  toggleDriftDrawerForAnchor,
} from "@/codeblock/CodeBlockNodeView";
import {
  findNumberAtOffset,
  openFloatingBitCalculator,
  parseNumericLiteral,
  type ParsedNumber,
} from "@/codeblock/engineeringDashboard";
import { hideCtrlHoverPeek } from "@/codeblock/ctrlHoverPeek";
import { bridge } from "@/services/bridge";
import {
  buildImeSafeInputRules,
  createSearchPlugin,
  extractOutline,
  findInitialSafeSelection,
  flashElement,
  inlineCtrlHoverKey,
  inlineReference,
  parseSourceAnchorMeta,
  pmSearchKey,
} from "./editorPlugins";
import {
  collectDocCodeSnippets,
  createInlineCodeNavController,
  findProseNumericAtCoords,
} from "./inlineCodeNav";
import { MathNodeView } from "@/viewers/MathNodeView";
import {
  DiagramEmbedNodeView,
  broadcastThemeToDiagrams,
} from "@/viewers/DiagramEmbedNodeView";
import {
  FrontmatterNodeView,
  HtmlCommentNodeView,
  broadcastAnchorChecksToComments,
} from "@/viewers/MetadataNodeView";
import { LinkPopover, type LinkPopoverState } from "./LinkPopover";
import { SlashMenu, filterSlashItems, type SlashMenuState } from "./SlashMenu";
import { createSelectionOverlayPlugin } from "./selectionOverlay";
import {
  clearChipSelection,
  copyActiveChip,
  createChipSelectionPlugin,
  extractPlainTextRange,
  getChipSelection,
} from "./chipSelectionPlugin";
import {
  handleProseMouseDown,
  type ClickCadenceState,
} from "./clickSelectionController";
import { dismissAllPassivePopovers } from "@/utils/overlayBus";
import {
  getMediaDarkOverride,
  makeMediaAdaptKey,
  resolveImageDarkMode,
  setMediaDarkOverride,
  subscribeMediaDarkAdapt,
} from "@/utils/darkMediaAdapt";
import {
  buildChipContextMenu,
  buildProseContextMenu,
} from "@/utils/contextMenuBuilder";
import {
  pulseSelectionCopy,
  readClipboardSafe,
  writeClipboardSafe,
} from "@/utils/copyFeedback";
import {
  claimInteractionFocus,
  createSurfaceId,
  registerInteractionSurface,
} from "./interactionBus";
import { inputCaretController } from "@/utils/inputCaretController";
import { findHeadingPosByFragment } from "@/utils/linkTarget";
import { scrollElementWithinContainer } from "@/utils/scrollWithin";

function countTextLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) count++;
  }
  return count;
}

export interface ProseMirrorEditorHandle {
  scrollToPos: (pos: number) => void;
  scrollToLine: (lineNo: number, opts?: { instant?: boolean; flash?: boolean }) => void;
  scrollToHeading: (fragment: string) => boolean;
  extractDiagramAtPos: (pos: number, markdownImageRef: string) => void;
  restoreInlineAtPos: (pos: number, htmlSource: string) => void;
  convertToHexBlockAtPos: (pos: number, rawText: string) => void;
  setSearch: (query: string, activeIndex: number) => number;
  replaceCurrent: (replacement: string) => number;
  replaceAll: (replacement: string) => number;
  clearSearch: () => void;
  applyMarkdownUndoable: (nextMarkdown: string) => void;
  undo: (opts?: { preserveScroll?: boolean }) => boolean;
  redo: (opts?: { preserveScroll?: boolean }) => boolean;
  focus: () => void;
}

interface ProseMirrorEditorProps {
  docKey: string;
  markdown: string;
  viewMode: ViewMode;
  theme: ThemeMode;
  f8Highlights: F8HighlightEntry[];
  readOnly?: boolean;
  anchorChecks?: AnchorCheckResult[];
  onChange?: (nextMarkdown: string) => void;
  onOutlineChange?: (outline: OutlineItem[]) => void;
  onSelectInspector?: (sel: InspectorSelection) => void;
  onToggleF8Term: (term: string, clearOnly: boolean) => void;
  onClearAllF8: () => void;
  onOpenContextMenu: (x: number, y: number, items: ContextMenuAction[]) => void;
  onPasteImage?: (file: File) => Promise<string | null>;
  onLargeHtmlPasted?: (pos: number, lang: "html" | "svg", content: string, lineCount: number) => void;
  onHexDumpPasted?: (pos: number, rawText: string) => void;
  onExtractDiagram?: (
    pos: number,
    lang: "html" | "svg",
    code: string,
    pngBase64: string | null
  ) => Promise<void>;
  onOpenLightbox?: (src: string, alt: string, rawSrc?: string, adaptKey?: string) => void;
  onOpenLink?: (href: string) => void;
  onOpenSymbolContext?: (loc: SymbolLocation, macroEval: MacroEvalResult | null) => void;
  onFindReferences: FindReferences;
  onTrackSymbol?: (symbolName: string, contextCode?: string) => void;
  onOpenStructLayout?: (sel: InspectorSelection) => void;
  onAnchorSynced?: (label: string) => void;
  onHistoryApplied?: () => void;
  editorRef?: React.MutableRefObject<ProseMirrorEditorHandle | null>;
}

const noop = () => {};
const noopAsyncNull = async () => null;
const noopAsyncVoid = async () => {};

export const ProseMirrorEditor: React.FC<ProseMirrorEditorProps> = React.memo(({
  docKey,
  markdown,
  viewMode,
  theme,
  f8Highlights,
  readOnly = false,
  anchorChecks = [],
  onChange = noop,
  onOutlineChange = noop,
  onSelectInspector = noop,
  onToggleF8Term,
  onClearAllF8,
  onOpenContextMenu,
  onPasteImage = noopAsyncNull,
  onLargeHtmlPasted = noop,
  onHexDumpPasted = noop,
  onExtractDiagram = noopAsyncVoid,
  onOpenLightbox,
  onOpenLink,
  onOpenSymbolContext,
  onFindReferences,
  onTrackSymbol,
  onOpenStructLayout,
  onAnchorSynced,
  onHistoryApplied,
  editorRef,
}) => {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const ctxRef = useRef<RoundtripContext>({ eol: "\n", trailingNewline: true });
  const lastEmittedRef = useRef<string>(markdown);
  const [linkPopover, setLinkPopover] = useState<LinkPopoverState | null>(null);
  const [slashState, setSlashState] = useState<SlashMenuState | null>(null);
  const slashStateRef = useRef<SlashMenuState | null>(null);
  slashStateRef.current = slashState;
  const isPointerDownRef = useRef(false);
  const anchorChecksRef = useRef<AnchorCheckResult[]>(anchorChecks);
  anchorChecksRef.current = anchorChecks;
  const clickStateRef = useRef<ClickCadenceState>({
    count: 0,
    time: 0,
    x: 0,
    y: 0,
  });
  const manualDragAnchorRef = useRef<number | null>(null);

  const viewModeRef = useRef<ViewMode>(viewMode);
  const themeRef = useRef<ThemeMode>(theme);
  const docKeyRef = useRef<string>(docKey);
  const f8Ref = useRef<F8HighlightEntry[]>(f8Highlights);
  const callbacksRef = useRef({
    onChange,
    onOutlineChange,
    onSelectInspector,
    onToggleF8Term,
    onClearAllF8,
    onOpenContextMenu,
    onPasteImage,
    onLargeHtmlPasted,
    onHexDumpPasted,
    onExtractDiagram,
    onOpenLightbox,
    onOpenLink,
    onOpenSymbolContext,
    onFindReferences,
    onTrackSymbol,
    onOpenStructLayout,
    onAnchorSynced,
    onHistoryApplied,
  });

  viewModeRef.current = viewMode;
  themeRef.current = theme;
  docKeyRef.current = docKey;
  f8Ref.current = f8Highlights;
  callbacksRef.current = {
    onChange,
    onOutlineChange,
    onSelectInspector,
    onToggleF8Term,
    onClearAllF8,
    onOpenContextMenu,
    onPasteImage,
    onLargeHtmlPasted,
    onHexDumpPasted,
    onExtractDiagram,
    onOpenLightbox,
    onOpenLink,
    onOpenSymbolContext,
    onFindReferences,
    onTrackSymbol,
    onOpenStructLayout,
    onAnchorSynced,
    onHistoryApplied,
  };

  useEffect(() => {
    if (!readOnly) broadcastF8Highlights(f8Highlights);
  }, [f8Highlights, readOnly]);

  useEffect(() => {
    if (!readOnly) {
      broadcastThemeToCodeBlocks(theme);
      broadcastThemeToDiagrams(theme);
    }
  }, [theme, readOnly]);

  useEffect(() => {
    if (!readOnly) broadcastViewModeToCodeBlocks(viewMode);
  }, [viewMode, readOnly]);

  useEffect(() => {
    if (!readOnly) {
      broadcastAnchorChecksToCodeBlocks(anchorChecks);
      broadcastAnchorChecksToComments(anchorChecks);
    }
  }, [anchorChecks, readOnly]);

  const inspectSourceAnchor = useCallback(async (rawComment: string) => {
    const meta = parseSourceAnchorMeta(rawComment);
    if (!meta || !callbacksRef.current.onOpenSymbolContext) return;
    // Try symbol lookup first if anchor points to a named C symbol
    if (meta.symbol) {
      try {
        const res = await bridge.lookupCodeSymbol({
          symbolName: meta.symbol,
          code: "",
          language: "c",
          anchorSrc: meta.src,
          allowClangd: viewModeRef.current !== "write",
        });
        if (res.definition) {
          callbacksRef.current.onOpenSymbolContext(res.definition, res.macroEval);
          return;
        }
      } catch {
        // Fallback to reading raw file below
      }
    }
    try {
      const content = await bridge.readMarkdownFile(meta.src);
      const allLines = content.split(/\r?\n/);
      let startLine = 1;
      let endLine = Math.min(allLines.length, 20);
      if (meta.lines) {
        const m = meta.lines.match(/^(\d+)(?:-(\d+))?$/);
        if (m) {
          startLine = Math.max(1, Number.parseInt(m[1], 10));
          endLine = Math.min(allLines.length, Number.parseInt(m[2] || m[1], 10));
        }
      } else if (meta.region) {
        const sIdx = allLines.findIndex((l) => l.includes(`emde:region ${meta.region}`));
        if (sIdx >= 0) {
          startLine = sIdx + 1;
          const eIdx = allLines.findIndex((l, i) => i > sIdx && l.includes("emde:endregion"));
          endLine = eIdx >= 0 ? eIdx + 1 : Math.min(allLines.length, startLine + 16);
        }
      } else if (meta.symbol) {
        const sIdx = allLines.findIndex((l) => l.includes(meta.symbol!));
        if (sIdx >= 0) {
          startLine = sIdx + 1;
          endLine = Math.min(allLines.length, startLine + 12);
        }
      }
      const winStart = allLines.length <= 2000 ? 1 : Math.max(1, startLine - 500);
      const winEnd = allLines.length <= 2000 ? allLines.length : Math.min(allLines.length, endLine + 500);
      const contextLines = [];
      for (let ln = winStart; ln <= winEnd; ln++) {
        contextLines.push({
          lineNo: ln,
          text: allLines[ln - 1] ?? "",
          highlight: ln >= startLine && ln <= endLine,
        });
      }
      const fileName = meta.src.split("/").pop() || meta.src;
      callbacksRef.current.onOpenSymbolContext(
        {
          name: meta.locatorLabel || fileName,
          kind: meta.symbol ? "symbol" : meta.region ? "region" : "lines",
          filePath: meta.src,
          relPath: meta.src,
          startLine,
          endLine,
          signature: `${fileName} › ${meta.locatorLabel || `L${startLine}-${endLine}`}`,
          contextLines,
          sourceEngine: "tree-sitter",
        },
        null
      );
    } catch {
      // File missing in workspace
    }
  }, []);

  const handleConfirmLink = useCallback((from: number, to: number, href: string | null) => {
    setLinkPopover(null);
    const view = viewRef.current;
    if (!view || from >= to || to > view.state.doc.content.size) return;
    let tr = view.state.tr.removeMark(from, to, emdeSchema.marks.link);
    if (href) {
      tr = tr.addMark(from, to, emdeSchema.marks.link.create({ href }));
    }
    view.dispatch(tr);
    view.focus();
  }, []);

  const executeSlashCommand = useCallback((commandId: string) => {
    const view = viewRef.current;
    const st = slashStateRef.current;
    if (!view || !st) return;
    setSlashState(null);

    let tr = view.state.tr.delete(st.from, st.to);
    const $pos = tr.doc.resolve(st.from);
    const blockStart = $pos.before($pos.depth);
    const blockEnd = $pos.after($pos.depth);
    const emptyParagraph = $pos.parent.type === emdeSchema.nodes.paragraph && $pos.parent.content.size === 0;

    const insertBlock = (node: PMNode) => {
      if (emptyParagraph) {
        tr = tr.replaceWith(blockStart, blockEnd, node);
      } else {
        tr = tr.insert(blockEnd, node);
      }
    };

    if (commandId === "code") {
      insertBlock(
        emdeSchema.nodes.code_block.create({ language: "c", info: "c", fence: "```", live: false })
      );
    } else if (commandId === "math") {
      insertBlock(emdeSchema.nodes.math_block.create({ latex: "f(x) = a x + b" }));
    } else if (commandId === "mermaid") {
      insertBlock(
        emdeSchema.nodes.code_block.create(
          { language: "mermaid", info: "mermaid", fence: "```", live: false },
          [emdeSchema.text("flowchart LR\n  A[开始] --> B[处理] --> C[完成]")]
        )
      );
    } else if (commandId === "html") {
      insertBlock(
        emdeSchema.nodes.code_block.create(
          { language: "html", info: "html live", fence: "```", live: true },
          [
            emdeSchema.text(
              '<!doctype html><html><body style="margin:0;padding:12px;font-family:sans-serif;background:var(--emde-bg);color:var(--emde-fg)"><div>交互卡片</div></body></html>'
            ),
          ]
        )
      );
    } else if (commandId === "table") {
      const th = (t: string) =>
        emdeSchema.nodes.table_header.create(null, emdeSchema.nodes.paragraph.create(null, emdeSchema.text(t)));
      const td = (t: string) =>
        emdeSchema.nodes.table_cell.create(null, emdeSchema.nodes.paragraph.create(null, emdeSchema.text(t)));
      const tableNode = emdeSchema.nodes.table.create(null, [
        emdeSchema.nodes.table_row.create(null, [th("字段"), th("说明"), th("备注")]),
        emdeSchema.nodes.table_row.create(null, [td("REG_A"), td("示例"), td("-")]),
        emdeSchema.nodes.table_row.create(null, [td("REG_B"), td("示例"), td("-")]),
      ]);
      insertBlock(tableNode);
    } else if (commandId === "h2" || commandId === "h3") {
      tr = tr.setBlockType(blockStart + 1, blockEnd - 1, emdeSchema.nodes.heading, {
        level: commandId === "h2" ? 2 : 3,
      });
    } else if (commandId === "todo") {
      const li = emdeSchema.nodes.list_item.create(
        { checked: false },
        emdeSchema.nodes.paragraph.create()
      );
      insertBlock(emdeSchema.nodes.bullet_list.create(null, [li]));
    } else if (commandId === "quote") {
      insertBlock(emdeSchema.nodes.blockquote.create(null, emdeSchema.nodes.paragraph.create()));
    } else if (commandId === "hr") {
      insertBlock(emdeSchema.nodes.horizontal_rule.create());
    }

    view.dispatch(tr.scrollIntoView());
    view.focus();
  }, []);

  useLayoutEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const surfaceId = createSurfaceId("prosemirror");

    const { doc, ctx } = parseMarkdownToDoc(markdown, { readOnly });
    let outline = readOnly ? [] : extractOutline(doc);
    ctxRef.current = ctx;
    lastEmittedRef.current = markdown;

    const state = EditorState.create({
      doc,
      selection: findInitialSafeSelection(doc),
      plugins: [
        ...(readOnly
          ? [
              createSearchPlugin(),
              createChipSelectionPlugin(),
              createSelectionOverlayPlugin(host),
            ]
          : [
              createImeGuardPlugin(),
              createSearchPlugin(),
              createChipSelectionPlugin(),
              createSelectionOverlayPlugin(host),
              tableEditing(),
              history({ depth: 200, newGroupDelay: 350 }),
              buildImeSafeInputRules(),
              createSmartPastePlugin({
                onPasteImage: (file) => callbacksRef.current.onPasteImage(file),
                onLargeHtmlPasted: (pos, lang, content, lineCount) =>
                  callbacksRef.current.onLargeHtmlPasted(pos, lang, content, lineCount),
                onHexDumpPasted: (pos, rawText) =>
                  callbacksRef.current.onHexDumpPasted(pos, rawText),
              }),
              keymap({
                "Mod-z": undo,
                "Mod-y": redo,
                "Shift-Mod-z": redo,
                "Mod-b": toggleMark(emdeSchema.marks.strong),
                "Mod-i": toggleMark(emdeSchema.marks.em),
                "Mod-`": toggleMark(emdeSchema.marks.code),
                "Alt-Shift-5": toggleMark(emdeSchema.marks.strike),
                "Shift-Ctrl-1": setBlockType(emdeSchema.nodes.heading, { level: 1 }),
                "Shift-Ctrl-2": setBlockType(emdeSchema.nodes.heading, { level: 2 }),
                "Shift-Ctrl-3": setBlockType(emdeSchema.nodes.heading, { level: 3 }),
                "Shift-Ctrl->": wrapIn(emdeSchema.nodes.blockquote),
                Enter: splitListItem(emdeSchema.nodes.list_item),
                Tab: (s, d, v) =>
                  isInTable(s) ? goToNextCell(1)(s, d, v) : sinkListItem(emdeSchema.nodes.list_item)(s, d),
                "Shift-Tab": (s, d, v) =>
                  isInTable(s)
                    ? goToNextCell(-1)(s, d, v)
                    : liftListItem(emdeSchema.nodes.list_item)(s, d),
                ArrowDown: (_s, _d, v) => (v ? enterCodeBlockFromProse(v, 1) : false),
                ArrowUp: (_s, _d, v) => (v ? enterCodeBlockFromProse(v, -1) : false),
              }),
              keymap(baseKeymap),
            ]),
        new Plugin<{ from: number; to: number } | null>({
          key: inlineCtrlHoverKey,
          state: {
            init: () => null,
            apply(tr, prev) {
              const meta = tr.getMeta(inlineCtrlHoverKey);
              if (meta !== undefined) return meta;
              if (tr.docChanged) return null;
              return prev;
            },
          },
          props: {
            decorations(st) {
              const range = inlineCtrlHoverKey.getState(st);
              if (!range || range.from >= range.to || range.to > st.doc.content.size) {
                return DecorationSet.empty;
              }
              return DecorationSet.create(st.doc, [
                Decoration.inline(range.from, range.to, { class: "is-ctrl-navigable" }),
              ]);
            },
          },
        }),
      ],
    });

    const inlineCodeNav = createInlineCodeNavController({
      getDocKey: () => docKeyRef.current,
      getViewMode: () => viewModeRef.current,
    });

    const view = new EditorView(host, {
      state,
      editable: () => !readOnly,
      nodeViews: {
        frontmatter: (node, v, getPos) => new FrontmatterNodeView(node, v, getPos),
        html_comment: (node, v, getPos) =>
          new HtmlCommentNodeView(node, v, getPos, (raw) => void inspectSourceAnchor(raw)),
        code_block: (node, v, getPos) =>
          new CodeBlockNodeView(node, v, getPos, {
            readOnly,
            getDocKey: () => docKeyRef.current,
            onFindReferences: (query) => callbacksRef.current.onFindReferences(query),
            getViewMode: () => viewModeRef.current,
            getTheme: () => themeRef.current,
            getF8Highlights: () => f8Ref.current,
            onToggleF8Term: (term, clearOnly) =>
              callbacksRef.current.onToggleF8Term(term, clearOnly),
            onClearAllF8: () => callbacksRef.current.onClearAllF8(),
            onSelectInspector: (sel) => callbacksRef.current.onSelectInspector(sel),
            onExtractDiagram: (pos, lang, code, png) =>
              callbacksRef.current.onExtractDiagram(pos, lang, code, png),
            onOpenContextMenu: (x, y, items) =>
              callbacksRef.current.onOpenContextMenu(x, y, items),
            onOpenSymbolContext: (loc, macro) =>
              callbacksRef.current.onOpenSymbolContext?.(loc, macro),
            onOpenStructLayout: (sel) =>
              callbacksRef.current.onOpenStructLayout?.(sel),
            onAnchorSynced: (label) =>
              callbacksRef.current.onAnchorSynced?.(label),
          }),
        math_block: (node, v, getPos) => new MathNodeView(node, v, getPos, true),
        math_inline: (node, v, getPos) => new MathNodeView(node, v, getPos, false),
        image: (node) => {
          const img = document.createElement("img");
          img.className = "emde-inline-image";
          img.draggable = false;
          let currentRaw = "";
          let currentResolved = "";
          let currentAdaptKey = "";
          const syncDarkAdapt = () => {
            const mode = resolveImageDarkMode(
              currentRaw,
              currentResolved,
              getMediaDarkOverride(currentAdaptKey)
            );
            img.setAttribute("data-dark-adapt", mode);
          };
          const apply = (n: PMNode) => {
            currentRaw = String(n.attrs.src || "");
            currentResolved = bridge.resolveAssetUrl(docKeyRef.current, currentRaw);
            currentAdaptKey = makeMediaAdaptKey(docKeyRef.current, `img:${currentRaw}`);
            img.src = currentResolved;
            img.setAttribute("data-raw-src", currentRaw);
            img.setAttribute("data-adapt-key", currentAdaptKey);
            img.alt = String(n.attrs.alt || "");
            if (n.attrs.title) img.title = String(n.attrs.title);
            else img.removeAttribute("title");
            syncDarkAdapt();
          };
          apply(node);
          const unsub = subscribeMediaDarkAdapt((key) => {
            if (key === currentAdaptKey) syncDarkAdapt();
          });
          return {
            dom: img,
            update(next) {
              if (next.type !== node.type) return false;
              const prevRaw = img.getAttribute("data-raw-src") || "";
              const nextRaw = String(next.attrs.src || "");
              const nextAlt = String(next.attrs.alt || "");
              const nextTitle = next.attrs.title ? String(next.attrs.title) : "";
              if (prevRaw !== nextRaw || img.alt !== nextAlt || img.title !== nextTitle) {
                apply(next);
              }
              return true;
            },
            selectNode() {
              img.draggable = false;
              img.classList.add("ProseMirror-selectednode");
            },
            deselectNode() {
              img.draggable = false;
              img.classList.remove("ProseMirror-selectednode");
            },
            destroy() {
              unsub();
            },
          };
        },
        diagram_embed: (node, v, getPos) =>
          new DiagramEmbedNodeView(node, v, getPos, {
            getCurrentDocPath: () => docKeyRef.current,
            getTheme: () => themeRef.current,
            onSelectInspector: (sel) => callbacksRef.current.onSelectInspector(sel),
            onOpenContextMenu: (x, y, items) =>
              callbacksRef.current.onOpenContextMenu(x, y, items),
            onRestoreInline: (pos, htmlSource) => {
              const target = v.state.doc.nodeAt(pos);
              if (!target || target.type !== emdeSchema.nodes.diagram_embed) return;
              const codeNode = emdeSchema.nodes.code_block.create(
                { language: "html", info: "html live", fence: "```", live: true },
                htmlSource ? [emdeSchema.text(htmlSource)] : []
              );
              const tr = closeHistory(
                v.state.tr.replaceWith(pos, pos + target.nodeSize, codeNode)
              );
              v.dispatch(tr);
            },
          }),
      },
      handleKeyDown(_v, event) {
        if (referenceShortcut(event) && viewModeRef.current !== "write") {
          const query = inlineReference(_v, _v.state.selection.head);
          if (!query) return false;
          callbacksRef.current.onFindReferences(query);
          return true;
        }
        const st = slashStateRef.current;
        if (!st) return false;
        const items = filterSlashItems(st.query);
        if (items.length === 0) {
          setSlashState(null);
          return false;
        }
        if (event.key === "ArrowDown") {
          event.preventDefault();
          setSlashState((prev) =>
            prev ? { ...prev, activeIdx: (prev.activeIdx + 1) % items.length } : null
          );
          return true;
        }
        if (event.key === "ArrowUp") {
          event.preventDefault();
          setSlashState((prev) =>
            prev ? { ...prev, activeIdx: (prev.activeIdx - 1 + items.length) % items.length } : null
          );
          return true;
        }
        if (event.key === "Enter") {
          event.preventDefault();
          const chosen = items[Math.min(st.activeIdx, items.length - 1)];
          if (chosen) executeSlashCommand(chosen.id);
          return true;
        }
        if (event.key === "Escape") {
          event.preventDefault();
          setSlashState(null);
          return true;
        }
        return false;
      },
      handleDOMEvents: {
        click: (_v, event) => {
          const target = event.target as HTMLElement | null;
          if (target?.closest("a[href]") && !target.closest(".emde-codeblock-wrapper, .emde-diagram-embed")) {
            event.preventDefault();
            return true;
          }
          return false;
        },
        dblclick: (_v, event) => {
          // Unified Class-B Object rule: double-click image opens Lightbox (single-click selects with blue ring)
          const target = event.target as HTMLElement;
          const img = target.closest("img.emde-inline-image") as HTMLImageElement | null;
          if (img && img.src) {
            event.preventDefault();
            event.stopPropagation();
            callbacksRef.current.onOpenLightbox?.(
              img.src,
              img.alt || "",
              img.getAttribute("data-raw-src") || "",
              img.getAttribute("data-adapt-key") || ""
            );
            return true;
          }
          return false;
        },
        copy: (v) => {
          // Unified 180ms copy-pulse on prose text range copy (chips handle their own blue-fill transition)
          if (
            !getChipSelection(v.state) &&
            !v.state.selection.empty &&
            !(v.state.selection instanceof NodeSelection)
          ) {
            pulseSelectionCopy(host.querySelector(".emde-pm-selection-layer"));
          }
          return false;
        },
        contextmenu: (v, event) => {
          const target = event.target as HTMLElement;
          if (
            target.closest(
              ".emde-codeblock-wrapper, .emde-diagram-embed, .emde-math-edit-wrap, .emde-fm-editor, textarea, input"
            )
          ) {
            return false;
          }
          event.preventDefault();
          claimInteractionFocus(surfaceId);
          dismissAllPassivePopovers();

          // If there is no active multi-char text range selection and the user right-clicks directly
          // on a Class-B Object/Chip (math, image, frontmatter, source anchor), focus it cleanly first.
          const initSel = v.state.selection;
          const hasInitialRange = !initSel.empty && !(initSel instanceof NodeSelection);
          if (!hasInitialRange) {
            const atomEl = target.closest(
              ".emde-math-inline, .emde-math-block, img.emde-inline-image, .emde-fm-bar, .emde-src-anchor"
            ) as HTMLElement | null;
            if (atomEl && !atomEl.classList.contains("is-editing")) {
              try {
                const rawPos = v.posAtDOM(atomEl, 0);
                const nodePos = [rawPos, rawPos - 1].find((p) => {
                  if (p < 0 || p >= v.state.doc.content.size) return false;
                  const n = v.state.doc.nodeAt(p);
                  return Boolean(
                    n &&
                      (n.type === emdeSchema.nodes.math_inline ||
                        n.type === emdeSchema.nodes.math_block ||
                        n.type === emdeSchema.nodes.image ||
                        n.type === emdeSchema.nodes.frontmatter ||
                        (n.type === emdeSchema.nodes.html_comment &&
                          /emde:src=/.test(String(n.attrs.content || ""))))
                  );
                });
                if (nodePos !== undefined) {
                  const curChip = getChipSelection(v.state);
                  if (!curChip || curChip.from !== nodePos) {
                    v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, nodePos)));
                  }
                }
              } catch {
                // Ignore unresolvable DOM positions
              }
            }
          }

          const { selection, doc } = v.state;
          const activeChip = getChipSelection(v.state);
          const hasRangeSel = !selection.empty && !(selection instanceof NodeSelection);

          // Class-B Object/Chip Context Menu (unified across math, inline code, image, frontmatter, source anchor)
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
                if (themeRef.current === "dark") {
                  const resolved = bridge.resolveAssetUrl(docKeyRef.current, imgSrc);
                  const adaptKey = makeMediaAdaptKey(docKeyRef.current, `img:${imgSrc}`);
                  const mode = resolveImageDarkMode(imgSrc, resolved, getMediaDarkOverride(adaptKey));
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
            if (activeChip.kind === "source_anchor" && chipNode) {
              const rawComment = String(chipNode.attrs.content || "");
              const meta = parseSourceAnchorMeta(rawComment);
              const isDrifted = Boolean(
                meta &&
                  anchorChecksRef.current.some(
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
                    toggleDriftDrawerForAnchor(meta.src, meta.locatorLabel);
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

            const chipItems = buildChipContextMenu({
              copyLabel: "复制",
              editLabel,
              onCopy: () => {
                copyActiveChip(v);
                v.focus();
              },
              onCut: () => {
                copyActiveChip(v);
                v.dispatch(v.state.tr.delete(activeChip.from, activeChip.to));
                v.focus();
              },
              onEdit: () => {
                if (activeChip.kind === "source_anchor" && chipNode) {
                  void inspectSourceAnchor(String(chipNode.attrs.content || ""));
                  return;
                }
                if (activeChip.kind === "image" && chipNode) {
                  const rawSrc = String(chipNode.attrs.src || "");
                  if (rawSrc) {
                    const resolved = bridge.resolveAssetUrl(docKeyRef.current, rawSrc);
                    const adaptKey = makeMediaAdaptKey(docKeyRef.current, `img:${rawSrc}`);
                    callbacksRef.current.onOpenLightbox?.(
                      resolved,
                      String(chipNode.attrs.alt || ""),
                      rawSrc,
                      adaptKey
                    );
                  }
                  return;
                }
                const domNode = v.nodeDOM(activeChip.from) as HTMLElement | null;
                domNode?.dispatchEvent(new CustomEvent("emde-open-edit"));
              },
              onDelete: () => {
                v.dispatch(v.state.tr.delete(activeChip.from, activeChip.to));
                v.focus();
              },
              extras,
            });

            callbacksRef.current.onOpenContextMenu(event.clientX, event.clientY, chipItems);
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
            viewModeRef.current !== "write" && target.closest("code.emde-inline-code")
              ? (() => {
                  const at = v.posAtCoords({ left: event.clientX, top: event.clientY });
                  return at ? inlineReference(v, at.pos) : undefined;
                })()
              : undefined;

          const proseBitCalcTarget = (() => {
            if (viewModeRef.current === "write") return null;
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

          const openProseBitCalc = (
            parsed: ParsedNumber,
            range: { from: number; to: number } | null,
            pointer: { x: number; y: number }
          ) => {
            const getBox = () => {
              if (!range) return null;
              try {
                const lb = v.coordsAtPos(range.from);
                const rb = v.coordsAtPos(range.to);
                return {
                  left: Math.min(lb.left, rb.left),
                  right: Math.max(lb.right, rb.right),
                  top: Math.min(lb.top, rb.top),
                  bottom: Math.max(lb.bottom, rb.bottom),
                };
              } catch {
                return null;
              }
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
              getDocKey: () => docKeyRef.current,
              scrollContainer: host.closest(".emde-document-scroll, .emde-ctx-md-rendered"),
              getAnchorBox: getBox,
              onPulseCopy: () => {
                pulseSelectionCopy(host.querySelector(".emde-pm-selection-layer"));
              },
            });
          };

          if (readOnly) {
            const roItems: ContextMenuAction[] = [];
            if (hasRangeSel) {
              roItems.push({
                id: "copy",
                label: "复制",
                shortcut: "Ctrl+C",
                run: () => {
                  writeClipboardSafe(selectedText);
                  pulseSelectionCopy(host.querySelector(".emde-pm-selection-layer"));
                },
              });
            }
            if (inlineRefQuery && callbacksRef.current.onTrackSymbol) {
              roItems.push({
                id: "inspect-symbol",
                label: `追踪符号 “${inlineRefQuery.symbol}”`,
                run: () => {
                  callbacksRef.current.onTrackSymbol?.(
                    inlineRefQuery.symbol,
                    collectDocCodeSnippets(v)
                  );
                },
              });
            }
            if (inlineRefQuery) {
              roItems.push({
                id: "find-refs",
                label: "查找引用",
                shortcut: "Shift+F12",
                run: () => callbacksRef.current.onFindReferences(inlineRefQuery),
              });
            }
            if (proseBitCalcTarget) {
              roItems.push({
                id: "bit-calc",
                label: "位计算器",
                run: () =>
                  openProseBitCalc(proseBitCalcTarget.parsed, proseBitCalcTarget.range, {
                    x: event.clientX,
                    y: event.clientY,
                  }),
              });
            }
            if (existingHref && callbacksRef.current.onOpenLink) {
              roItems.push({
                id: "open-link",
                label: "打开链接",
                run: () => callbacksRef.current.onOpenLink?.(existingHref!),
              });
            }
            roItems.push({
              id: "select-all",
              label: "全选",
              shortcut: "Ctrl+A",
              run: () => {
                v.dispatch(
                  v.state.tr.setSelection(
                    TextSelection.create(v.state.doc, 1, Math.max(1, v.state.doc.content.size - 1))
                  )
                );
              },
            });
            callbacksRef.current.onOpenContextMenu(event.clientX, event.clientY, roItems);
            return true;
          }

          const items = buildProseContextMenu({
            hasRangeSelection: hasRangeSel,
            existingLinkHref: existingHref,
            core: {
              hasSelection: hasRangeSel,
              onCut: () => {
                if (!hasRangeSel) return;
                writeClipboardSafe(selectedText);
                v.dispatch(v.state.tr.deleteSelection());
                v.focus();
              },
              onCopy: () => {
                if (!hasRangeSel) return;
                writeClipboardSafe(selectedText);
                pulseSelectionCopy(host.querySelector(".emde-pm-selection-layer"));
                v.focus();
              },
              onPaste: () => {
                void readClipboardSafe().then((clip) => {
                  if (!clip) return;
                  v.dispatch(v.state.tr.insertText(clip));
                  v.focus();
                });
              },
              onSelectAll: () => {
                v.dispatch(
                  v.state.tr.setSelection(
                    TextSelection.create(v.state.doc, 1, Math.max(1, v.state.doc.content.size - 1))
                  )
                );
                v.focus();
              },
            },
            onBold: () => {
              toggleMark(emdeSchema.marks.strong)(v.state, v.dispatch);
              v.focus();
            },
            onItalic: () => {
              toggleMark(emdeSchema.marks.em)(v.state, v.dispatch);
              v.focus();
            },
            onStrike: () => {
              toggleMark(emdeSchema.marks.strike)(v.state, v.dispatch);
              v.focus();
            },
            onInlineCode: () => {
              toggleMark(emdeSchema.marks.code)(v.state, v.dispatch);
              v.focus();
            },
            onOpenLink:
              existingHref && callbacksRef.current.onOpenLink
                ? () => callbacksRef.current.onOpenLink?.(existingHref!)
                : undefined,
            onEditLink: () => {
              setLinkPopover({
                left: anchorLeft,
                top: anchorTop,
                from: linkFrom,
                to: linkTo,
                initialHref: existingHref || "",
                hasExistingLink: Boolean(existingHref),
              });
            },
            onRemoveLink: existingHref
              ? () => {
                  v.dispatch(v.state.tr.removeMark(linkFrom, linkTo, emdeSchema.marks.link));
                  v.focus();
                }
              : undefined,
            onInspectSymbol:
              inlineRefQuery && callbacksRef.current.onTrackSymbol
                ? () => {
                    callbacksRef.current.onTrackSymbol?.(
                      inlineRefQuery.symbol,
                      collectDocCodeSnippets(v)
                    );
                  }
                : undefined,
            onFindReferences: inlineRefQuery
              ? () => callbacksRef.current.onFindReferences(inlineRefQuery)
              : undefined,
            onOpenBitCalculator: proseBitCalcTarget
              ? () =>
                  openProseBitCalc(proseBitCalcTarget.parsed, proseBitCalcTarget.range, {
                    x: event.clientX,
                    y: event.clientY,
                  })
              : undefined,
            table:
              target.closest("table") && isInTable(v.state)
                ? {
                    onAddRow: () => {
                      addRowAfter(v.state, v.dispatch);
                      v.focus();
                    },
                    onAddCol: () => {
                      addColumnAfter(v.state, v.dispatch);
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
                    onDeleteTable: () => {
                      deleteTable(v.state, v.dispatch);
                      v.focus();
                    },
                  }
                : null,
          });

          callbacksRef.current.onOpenContextMenu(event.clientX, event.clientY, items);
          return true;
        },
        mousedown: (v, event) => {
          const target = event.target as HTMLElement;
          if (
            !target.closest(".emde-codeblock-wrapper") &&
            !target.closest(".emde-number-hover") &&
            !target.closest(".emde-context-menu")
          ) {
            claimInteractionFocus(surfaceId);
            clearOtherCodeBlockSelections();
          }
          if (event.button === 0) {
            isPointerDownRef.current = true;
            manualDragAnchorRef.current = null;
          }

          if (
            !target.closest(".emde-codeblock-wrapper") &&
            !target.closest(".emde-diagram-embed") &&
            !target.closest("img.emde-inline-image")
          ) {
            callbacksRef.current.onSelectInspector({ kind: "none" });
          }

          const taskLi = target.closest("li.emde-task-item") as HTMLElement | null;
          if (taskLi) {
            const rect = taskLi.getBoundingClientRect();
            if (event.clientX - rect.left <= 24) {
              const pos = view.posAtDOM(taskLi, 0);
              const $pos = view.state.doc.resolve(pos);
              for (let d = $pos.depth; d > 0; d--) {
                const n = $pos.node(d);
                if (!readOnly && n.type === emdeSchema.nodes.list_item && typeof n.attrs.checked === "boolean") {
                  const itemPos = $pos.before(d);
                  const tr = view.state.tr.setNodeMarkup(itemPos, undefined, {
                    ...n.attrs,
                    checked: !n.attrs.checked,
                  });
                  view.dispatch(tr);
                  event.preventDefault();
                  return true;
                }
              }
            }
          }

          // Unified Ctrl+Click Navigation inside Prose (inline code symbols/files + source anchors + prefixed numbers)
          if (event.button === 0 && (event.ctrlKey || event.metaKey)) {
            const linkEl = target.closest("a[href]") as HTMLAnchorElement | null;
            if (linkEl && !target.closest(".emde-codeblock-wrapper, .emde-diagram-embed")) {
              const rawHref = linkEl.getAttribute("href") || "";
              if (rawHref && callbacksRef.current.onOpenLink) {
                event.preventDefault();
                event.stopPropagation();
                isPointerDownRef.current = false;
                hideCtrlHoverPeek();
                callbacksRef.current.onOpenLink(rawHref);
                return true;
              }
            }

            if (viewModeRef.current !== "write") {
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
                      isPointerDownRef.current = false;
                      void inspectSourceAnchor(raw);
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
                const cached = inlineCodeNav.peekCached(inlineCodeEl, clickCoords);
                event.preventDefault();
                event.stopPropagation();
                isPointerDownRef.current = false;
                if (cached === null) {
                  return true;
                }
                void inlineCodeNav.resolve(v, inlineCodeEl, clickCoords).then((result) => {
                  if (!result) return;
                  const { nav } = result;
                  if (nav.kind === "anchor") {
                    void inspectSourceAnchor(nav.rawComment);
                  } else if (nav.kind === "file") {
                    void inspectSourceAnchor(`<!-- emde:src="${nav.relPath}" lines="1-1" -->`);
                  } else if (nav.kind === "symbol" && callbacksRef.current.onTrackSymbol) {
                    callbacksRef.current.onTrackSymbol(nav.symbol, collectDocCodeSnippets(v));
                  } else if (nav.kind === "number") {
                    const getBox = () => {
                      if (result.range) {
                        try {
                          const lb = v.coordsAtPos(result.range.from);
                          const rb = v.coordsAtPos(result.range.to);
                          return {
                            left: Math.min(lb.left, rb.left),
                            right: Math.max(lb.right, rb.right),
                            top: Math.min(lb.top, rb.top),
                            bottom: Math.max(lb.bottom, rb.bottom),
                          };
                        } catch {
                          // fallback
                        }
                      }
                      const r = inlineCodeEl.getBoundingClientRect();
                      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom };
                    };
                    hideCtrlHoverPeek();
                    openFloatingBitCalculator({
                      parsed: nav.parsed,
                      anchorBox: getBox(),
                      pointer: clickCoords,
                      getDocKey: () => docKeyRef.current,
                      scrollContainer: host.closest(".emde-document-scroll, .emde-ctx-md-rendered"),
                      getAnchorBox: getBox,
                      onPulseCopy: () => {
                        pulseSelectionCopy(host.querySelector(".emde-pm-selection-layer"));
                      },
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
                  isPointerDownRef.current = false;
                  const getBox = () => {
                    try {
                      const lb = v.coordsAtPos(proseNum.range.from);
                      const rb = v.coordsAtPos(proseNum.range.to);
                      return {
                        left: Math.min(lb.left, rb.left),
                        right: Math.max(lb.right, rb.right),
                        top: Math.min(lb.top, rb.top),
                        bottom: Math.max(lb.bottom, rb.bottom),
                      };
                    } catch {
                      return null;
                    }
                  };
                  hideCtrlHoverPeek();
                  openFloatingBitCalculator({
                    parsed: proseNum.parsed,
                    anchorBox: getBox() ?? {
                      left: clickCoords.x - 16,
                      right: clickCoords.x + 16,
                      top: clickCoords.y - 8,
                      bottom: clickCoords.y + 8,
                    },
                    pointer: clickCoords,
                    getDocKey: () => docKeyRef.current,
                    scrollContainer: host.closest(".emde-document-scroll, .emde-ctx-md-rendered"),
                    getAnchorBox: getBox,
                    onPulseCopy: () => {
                      pulseSelectionCopy(host.querySelector(".emde-pm-selection-layer"));
                    },
                  });
                  return true;
                }
              }
            }

            // Suppress ProseMirror's legacy Ctrl+Click block NodeSelection on headings/paragraphs/lists
            if (
              !target.closest(
                ".emde-codeblock-wrapper, .emde-math-popover, .emde-fm-editor, textarea, input, a"
              )
            ) {
              event.preventDefault();
              isPointerDownRef.current = false;
              return true;
            }
          }

          // Unified Class-B Atom click handler:
          // - Single-click (detail === 1) deterministically focuses & selects the atom (preventing stray carets on `:` / `,`).
          // - Double-click (detail >= 2) opens edit/preview (Math, Frontmatter & Source Anchor handle their own edit/inspect; Image opens Lightbox).
          if (event.button === 0 && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const atomEl = target.closest(
              ".emde-math-inline, .emde-math-block, .emde-fm-bar, .emde-src-anchor, img.emde-inline-image"
            ) as HTMLElement | null;
            if (atomEl && !atomEl.classList.contains("is-editing")) {
              if (event.detail >= 2 && atomEl.matches("img.emde-inline-image")) {
                const img = atomEl as HTMLImageElement;
                if (img.src) {
                  event.preventDefault();
                  callbacksRef.current.onOpenLightbox?.(
                    img.src,
                    img.alt || "",
                    img.getAttribute("data-raw-src") || "",
                    img.getAttribute("data-adapt-key") || ""
                  );
                  return true;
                }
              }
              if (event.detail <= 1) {
                try {
                  const rawPos = v.posAtDOM(atomEl, 0);
                  const nodePos = [rawPos, rawPos - 1].find((p) => {
                    if (p < 0 || p >= v.state.doc.content.size) return false;
                    const n = v.state.doc.nodeAt(p);
                    return Boolean(
                      n &&
                        (n.type === emdeSchema.nodes.math_inline ||
                          n.type === emdeSchema.nodes.math_block ||
                          n.type === emdeSchema.nodes.image ||
                          n.type === emdeSchema.nodes.frontmatter ||
                          (n.type === emdeSchema.nodes.html_comment &&
                            /emde:src=/.test(String(n.attrs.content || ""))))
                    );
                  });
                  if (nodePos !== undefined) {
                    event.preventDefault();
                    v.focus();
                    v.dispatch(v.state.tr.setSelection(NodeSelection.create(v.state.doc, nodePos)));
                    return true;
                  }
                } catch {
                  // Fall through to default ProseMirror handler
                }
              }
            }
          }

          // Unified, deterministic single / double / triple-click controller for prose text (including inline code)
          const clickRes = handleProseMouseDown(v, event, clickStateRef.current);
          if (clickRes.manualDragAnchor !== null) {
            manualDragAnchorRef.current = clickRes.manualDragAnchor;
          }
          return clickRes.handled;
        },
      },
      dispatchTransaction(tr) {
        const nextState = view.state.apply(tr);
        view.updateState(nextState);

        if (!readOnly && isHistoryTransaction(tr)) {
          callbacksRef.current.onHistoryApplied?.();
        }

        if (!readOnly && tr.docChanged) {
          const serialized = serializeDocToMarkdown(nextState.doc, ctxRef.current);
          lastEmittedRef.current = serialized;
          callbacksRef.current.onChange(serialized);
          const nextOutline = extractOutline(nextState.doc);
          if (outline.length !== nextOutline.length || nextOutline.some((item, i) =>
            item.pos !== outline[i].pos || item.level !== outline[i].level || item.text !== outline[i].text
          )) {
            outline = nextOutline;
            callbacksRef.current.onOutlineChange(outline);
          }
        }

        if (readOnly) return;

        // Detect `/` slash command trigger at caret in prose paragraphs
        const sel = nextState.selection;
        if (
          sel.empty &&
          sel.$from.parent.type === emdeSchema.nodes.paragraph &&
          !isImeComposing(view)
        ) {
          const textBefore = sel.$from.parent.textBetween(0, sel.$from.parentOffset, "\uFFFC", "\uFFFC");
          const m = textBefore.match(/(?:^|\s)\/([a-zA-Z0-9\u4e00-\u9fa5_-]*)$/);
          if (m) {
            const query = m[1];
            const items = filterSlashItems(query);
            if (items.length > 0) {
              const slashFrom = sel.from - query.length - 1;
              try {
                const coords = view.coordsAtPos(sel.from);
                setSlashState((prev) => ({
                  from: slashFrom,
                  to: sel.from,
                  query,
                  left: coords.left,
                  top: coords.bottom,
                  activeIdx: prev && prev.query === query ? prev.activeIdx : 0,
                }));
              } catch {
                setSlashState(null);
              }
            } else {
              setSlashState(null);
            }
          } else if (slashStateRef.current) {
            setSlashState(null);
          }
        } else if (slashStateRef.current) {
          setSlashState(null);
        }
      },
    });

    const onWindowMouseMove = (ev: MouseEvent) => {
      const anchor = manualDragAnchorRef.current;
      if (!isPointerDownRef.current || anchor === null || !viewRef.current) return;
      const curView = viewRef.current;
      const hit = curView.posAtCoords({ left: ev.clientX, top: ev.clientY });
      if (!hit) return;
      const { selection } = curView.state;
      if (selection.anchor !== anchor || selection.head !== hit.pos) {
        curView.dispatch(
          curView.state.tr.setSelection(TextSelection.create(curView.state.doc, anchor, hit.pos))
        );
      }
    };

    const onWindowMouseUp = () => {
      if (!isPointerDownRef.current) return;
      isPointerDownRef.current = false;
      manualDragAnchorRef.current = null;
      const curView = viewRef.current;
      if (!curView) return;
      // Ensure ProseMirror selection is synced with any browser DOM drag selection
      if (curView.state.selection.empty) {
        const domSel = window.getSelection();
        if (
          domSel &&
          !domSel.isCollapsed &&
          domSel.anchorNode &&
          domSel.focusNode &&
          curView.dom.contains(domSel.anchorNode) &&
          curView.dom.contains(domSel.focusNode)
        ) {
          try {
            const aPos = curView.posAtDOM(domSel.anchorNode, domSel.anchorOffset);
            const fPos = curView.posAtDOM(domSel.focusNode, domSel.focusOffset);
            if (aPos !== fPos) {
              curView.dispatch(
                curView.state.tr.setSelection(
                  TextSelection.create(curView.state.doc, aPos, fPos)
                )
              );
            }
          } catch {
            // Ignore if DOM range crosses non-editable nodeView boundaries
          }
        }
      }
    };

    const unregisterSurface = registerInteractionSurface(surfaceId, () => {
      clearChipSelection(view);
      if (!view.state.selection.empty && !(view.state.selection instanceof NodeSelection)) {
        view.dispatch(
          view.state.tr.setSelection(TextSelection.create(view.state.doc, view.state.selection.head))
        );
      }
    });

    const detachInlineCodeNav = inlineCodeNav.attach(view);
    window.addEventListener("mousemove", onWindowMouseMove);
    window.addEventListener("mouseup", onWindowMouseUp);

    viewRef.current = view;
    if (!readOnly) {
      callbacksRef.current.onOutlineChange(outline);
    }

    const getScrollContainer = () =>
      host.closest(".emde-document-scroll, .emde-ctx-md-rendered") as HTMLElement | null;

    if (editorRef) {
      editorRef.current = {
        scrollToPos(pos: number) {
          const domInfo = view.domAtPos(Math.min(pos + 1, view.state.doc.content.size));
          const el =
            domInfo.node instanceof HTMLElement ? domInfo.node : domInfo.node.parentElement;
          scrollElementWithinContainer(el, getScrollContainer(), {
            block: "start",
            behavior: "smooth",
          });
          flashElement(el);
        },
        scrollToHeading(fragment: string): boolean {
          const headings = extractOutline(view.state.doc);
          const pos = findHeadingPosByFragment(headings, fragment);
          if (pos === null) return false;
          const domInfo = view.domAtPos(Math.min(pos + 1, view.state.doc.content.size));
          const el =
            domInfo.node instanceof HTMLElement ? domInfo.node : domInfo.node.parentElement;
          scrollElementWithinContainer(el, getScrollContainer(), {
            block: "start",
            behavior: "smooth",
          });
          flashElement(el);
          return true;
        },
        scrollToLine(lineNo: number, opts?: { instant?: boolean; flash?: boolean }) {
          // Map 1-based markdown line number to corresponding top-level ProseMirror block
          let currentLine = 1;
          let targetPos = 0;
          let targetBlockStart = 1;
          let targetChild: PMNode | null = null;
          let pos = 0;
          for (let i = 0; i < view.state.doc.childCount; i++) {
            const child = view.state.doc.child(i);
            const raw = (child.attrs.rawSource as string | null) || serializeBlockFresh(child);
            const blockLines = countTextLines(raw);
            const endLine = currentLine + blockLines - 1;
            targetPos = pos;
            targetBlockStart = currentLine;
            targetChild = child;
            if (lineNo <= endLine) break;
            const nextChild = i + 1 < view.state.doc.childCount ? view.state.doc.child(i + 1) : null;
            const tight =
              child.type === emdeSchema.nodes.html_comment &&
              nextChild?.type === emdeSchema.nodes.code_block;
            currentLine = endLine + (tight ? 1 : 2);
            pos += child.nodeSize;
          }
          const nodeDom = view.nodeDOM(targetPos);
          let el: HTMLElement | null =
            nodeDom instanceof HTMLElement
              ? nodeDom
              : view.domAtPos(Math.min(targetPos + 1, view.state.doc.content.size)).node.parentElement;
          // If line falls inside a fenced code block, pinpoint its exact rendered `.cm-line`!
          if (targetChild?.type === emdeSchema.nodes.code_block && nodeDom instanceof HTMLElement) {
            const innerIdx = Math.max(0, lineNo - targetBlockStart - 1);
            const cmLines = nodeDom.querySelectorAll<HTMLElement>(".cm-content > .cm-line");
            if (cmLines[innerIdx]) {
              el = cmLines[innerIdx];
            }
          }
          scrollElementWithinContainer(el, getScrollContainer(), {
            block: "center",
            behavior: opts?.instant ? "auto" : "smooth",
          });
          if (opts?.flash !== false) {
            flashElement(el);
          }
        },
        extractDiagramAtPos(pos: number, markdownImageRef: string) {
          const node = view.state.doc.nodeAt(pos);
          if (!node || node.type !== emdeSchema.nodes.code_block) return;
          const match = markdownImageRef.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
          if (!match) return;
          const alt = match[1];
          const src = match[2];
          const emdeMatch = src.match(/#emde=([^&#\s]+)$/);
          const diagramNode = emdeSchema.nodes.diagram_embed.create({
            alt,
            src,
            emdeFile: emdeMatch ? emdeMatch[1] : "",
          });
          const tr = closeHistory(
            view.state.tr.replaceWith(pos, pos + node.nodeSize, diagramNode)
          );
          view.dispatch(tr);
        },
        restoreInlineAtPos(pos: number, htmlSource: string) {
          const node = view.state.doc.nodeAt(pos);
          if (!node || node.type !== emdeSchema.nodes.diagram_embed) return;
          const codeNode = emdeSchema.nodes.code_block.create(
            { language: "html", info: "html live", fence: "```", live: true },
            htmlSource ? [emdeSchema.text(htmlSource)] : []
          );
          view.dispatch(
            closeHistory(view.state.tr.replaceWith(pos, pos + node.nodeSize, codeNode))
          );
        },
        convertToHexBlockAtPos(pos: number, rawText: string) {
          const $pos = view.state.doc.resolve(Math.min(pos, view.state.doc.content.size));
          const start = $pos.before($pos.depth || 1);
          const end = $pos.after($pos.depth || 1);
          const hexNode = emdeSchema.nodes.code_block.create(
            { language: "hex", info: "hex", fence: "```", live: false },
            emdeSchema.text(rawText)
          );
          const tr = view.state.tr.replaceWith(start, end, hexNode);
          view.dispatch(tr);
        },
        setSearch(query: string, activeIndex: number): number {
          const tr = view.state.tr.setMeta(pmSearchKey, { query, activeIndex });
          view.dispatch(tr);
          const searchState = pmSearchKey.getState(view.state);
          if (searchState && searchState.activeIndex >= 0) {
            const match = searchState.matches[searchState.activeIndex];
            if (match) {
              const domInfo = view.domAtPos(match.from);
              const el =
                domInfo.node instanceof HTMLElement ? domInfo.node : domInfo.node.parentElement;
              scrollElementWithinContainer(el, getScrollContainer(), {
                block: "center",
                behavior: "smooth",
              });
            }
          }
          return searchState?.matches.length ?? 0;
        },
        replaceCurrent(replacement: string): number {
          const st = pmSearchKey.getState(view.state);
          if (!st || st.activeIndex < 0 || !st.matches[st.activeIndex]) return 0;
          const m = st.matches[st.activeIndex];
          const tr = view.state.tr.insertText(replacement, m.from, m.to);
          tr.setMeta(pmSearchKey, { query: st.query, activeIndex: st.activeIndex });
          view.dispatch(tr);
          return pmSearchKey.getState(view.state)?.matches.length ?? 0;
        },
        replaceAll(replacement: string): number {
          const st = pmSearchKey.getState(view.state);
          if (!st || st.matches.length === 0) return 0;
          let tr = view.state.tr;
          // Apply in reverse document order so earlier positions stay exact in ONE undoable transaction
          for (let i = st.matches.length - 1; i >= 0; i--) {
            const m = st.matches[i];
            tr = tr.insertText(replacement, m.from, m.to);
          }
          tr.setMeta(pmSearchKey, { query: st.query, activeIndex: 0 });
          view.dispatch(tr);
          return st.matches.length;
        },
        clearSearch() {
          view.dispatch(view.state.tr.setMeta(pmSearchKey, { query: "", activeIndex: -1 }));
        },
        applyMarkdownUndoable(nextMarkdown: string) {
          const { doc: nextDoc, ctx: nextCtx } = parseMarkdownToDoc(nextMarkdown);
          ctxRef.current = nextCtx;
          const tr = closeHistory(
            view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
          );
          view.dispatch(tr);
          view.focus();
        },
        undo(opts?: { preserveScroll?: boolean }): boolean {
          const applied = (opts?.preserveScroll ? undoNoScroll : undo)(view.state, view.dispatch);
          if (applied && !opts?.preserveScroll) {
            view.focus();
          }
          return applied;
        },
        redo(opts?: { preserveScroll?: boolean }): boolean {
          const applied = (opts?.preserveScroll ? redoNoScroll : redo)(view.state, view.dispatch);
          if (applied && !opts?.preserveScroll) {
            view.focus();
          }
          return applied;
        },
        focus() {
          view.focus();
        },
      };
    }

    return () => {
      if (!readOnly) inputCaretController.hide();
      unregisterSurface();
      detachInlineCodeNav();
      window.removeEventListener("mousemove", onWindowMouseMove);
      window.removeEventListener("mouseup", onWindowMouseUp);
      if (editorRef) editorRef.current = null;
      view.destroy();
      viewRef.current = null;
    };
  }, [docKey]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || markdown === lastEmittedRef.current) return;
    const { doc, ctx } = parseMarkdownToDoc(markdown, { readOnly });
    ctxRef.current = ctx;
    lastEmittedRef.current = markdown;
    const tr = view.state.tr.replaceWith(0, view.state.doc.content.size, doc.content);
    if (tr.selection instanceof NodeSelection && tr.selection.node.type === emdeSchema.nodes.frontmatter) {
      tr.setSelection(findInitialSafeSelection(tr.doc));
    }
    view.dispatch(tr);
  }, [markdown]);

  return (
    <>
      <div
        className={`emde-pm-surface ${readOnly ? "emde-pm-readonly " : ""}emde-mode-${viewMode}`}
        data-testid={readOnly ? "prosemirror-preview" : "prosemirror-editor"}
        ref={hostRef}
      />
      {!readOnly && (
        <>
          <LinkPopover
            state={linkPopover}
            onConfirm={handleConfirmLink}
            onClose={() => {
              setLinkPopover(null);
              viewRef.current?.focus();
            }}
          />
          <SlashMenu
            state={slashState}
            items={slashState ? filterSlashItems(slashState.query) : []}
            onSelect={executeSlashCommand}
            onHoverIdx={(idx) => setSlashState((prev) => (prev ? { ...prev, activeIdx: idx } : null))}
            onClose={() => setSlashState(null)}
          />
        </>
      )}
    </>
  );
});
