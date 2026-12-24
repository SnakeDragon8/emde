import { referenceShortcut, type FindReferences } from "@/services/references";
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { EditorState, NodeSelection, Plugin, TextSelection } from "prosemirror-state";
import { Decoration, DecorationSet, EditorView } from "prosemirror-view";
import { history, isHistoryTransaction, redo, undo } from "prosemirror-history";
import { keymap } from "prosemirror-keymap";
import { baseKeymap, toggleMark } from "prosemirror-commands";
import { liftListItem, sinkListItem } from "prosemirror-schema-list";
import { goToNextCell, isInTable, tableEditing } from "prosemirror-tables";
import type {
  AnchorCheckResult,
  ContextMenuEntry,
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
  type RoundtripContext,
} from "./markdownRoundtrip";
import { createImeGuardPlugin, isImeComposing } from "./imeGuard";
import { createSmartPastePlugin } from "./pasteHandler";
import {
  broadcastAnchorChecksToCodeBlocks,
  broadcastF8Highlights,
  broadcastThemeToCodeBlocks,
  broadcastViewModeToCodeBlocks,
  enterCodeBlockFromProse,
} from "@/codeblock/CodeBlockNodeView";
import { bridge } from "@/services/bridge";
import {
  buildImeSafeInputRules,
  createSearchPlugin,
  extractOutline,
  findInitialSafeSelection,
  inlineCtrlHoverKey,
  inlineReference,
  parseSourceAnchorMeta,
} from "./editorPlugins";
import { createInlineCodeNavController } from "./inlineCodeNav";
import { broadcastThemeToDiagrams } from "@/viewers/DiagramEmbedNodeView";
import { broadcastAnchorChecksToComments } from "@/viewers/MetadataNodeView";
import { LinkPopover, type LinkPopoverState } from "./LinkPopover";
import { SlashMenu, filterSlashItems, type SlashMenuState } from "./SlashMenu";
import { createSelectionOverlayPlugin } from "./selectionOverlay";
import {
  clearChipSelection,
  createChipSelectionPlugin,
  getChipSelection,
} from "./chipSelectionPlugin";
import type { ClickCadenceState } from "./clickSelectionController";
import { pulseSelectionCopy } from "@/utils/copyFeedback";
import { createSurfaceId, registerInteractionSurface } from "./interactionBus";
import { inputCaretController } from "@/utils/inputCaretController";
import {
  addRowAfter,
  clearInlineFormatting,
  copySelectionAsMarkdown,
  deleteRow,
  insertDocumentBlock,
  moveTableColumn,
  moveTableRow,
  pastePlainTextIntoView,
  setHeadingLevel,
  setParagraphBlock,
  toggleBlockquote,
  toggleListKind,
} from "./pmCommands";
import {
  createProseMirrorEditorHandle,
  executeSlashCommandOnView,
  type ProseMirrorEditorHandle,
} from "./pmEditorHandle";
import { createFocusHighlightPlugin } from "./pmLineFocus";
import { createEmdeNodeViews } from "./pmNodeViews";
import { handleProseContextMenu } from "./pmContextMenu";
import { handleProseEditorMouseDown } from "./pmMouseDown";
import {
  adjustHeadingLevel,
  createSelectionWrapPlugin,
  exitTableToAdjacentBlock,
  handleExitInlineMarkRight,
  handleSmartBackspace,
  handleSmartEnter,
  handleSmartTableTab,
  handleTableVerticalEscape,
  META_AUTO_FOCUS_CODE,
  META_AUTO_OPEN_EDIT,
  META_AUTO_OPEN_LANG_PICKER,
  selectCurrentLine,
  selectCurrentWord,
} from "./typoraKeymap";

export type { ProseMirrorEditorHandle } from "./pmEditorHandle";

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
  onOpenContextMenu: (x: number, y: number, items: ContextMenuEntry[]) => void;
  onPickImage?: () => void;
  onPasteImage?: (file: File) => Promise<string | null>;
  onLargeHtmlPasted?: (pos: number, lang: "html" | "svg", content: string, lineCount: number) => void;
  onHexDumpPasted?: (pos: number, rawText: string) => void;
  onExtractDiagram?: (
    pos: number,
    lang: "html" | "svg",
    code: string,
    pngBase64: string | null
  ) => Promise<void>;
  onOpenLightbox?: (
    src: string,
    alt: string,
    rawSrc?: string,
    adaptKey?: string,
    asciiDiagram?: { code: string; title?: string }
  ) => void;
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
  onPickImage,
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
  const isPointerDownRef = useRef(false);
  const anchorChecksRef = useRef<AnchorCheckResult[]>(anchorChecks);
  const clickStateRef = useRef<ClickCadenceState>({ count: 0, time: 0, x: 0, y: 0 });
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
    onPickImage,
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

  useLayoutEffect(() => {
    slashStateRef.current = slashState;
    anchorChecksRef.current = anchorChecks;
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
      onPickImage,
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
  });

  useEffect(() => {
    if (viewRef.current) broadcastF8Highlights(f8Highlights, viewRef.current);
  }, [f8Highlights]);

  useEffect(() => {
    if (viewRef.current) {
      broadcastThemeToCodeBlocks(theme, viewRef.current);
      broadcastThemeToDiagrams(theme, viewRef.current);
    }
  }, [theme]);

  useEffect(() => {
    if (viewRef.current) broadcastViewModeToCodeBlocks(viewMode, viewRef.current);
  }, [viewMode]);

  useEffect(() => {
    if (!readOnly && viewRef.current) {
      broadcastAnchorChecksToCodeBlocks(anchorChecks, viewRef.current);
      broadcastAnchorChecksToComments(anchorChecks, viewRef.current);
    }
  }, [anchorChecks, readOnly]);

  const inspectSourceAnchor = useCallback(async (rawComment: string) => {
    const meta = parseSourceAnchorMeta(rawComment);
    if (!meta || !callbacksRef.current.onOpenSymbolContext) return;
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
          origin: { kind: "workspaceFile", relPath: meta.src },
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
    if (!view || from > to || to > view.state.doc.content.size) return;
    if (from === to) {
      if (href) {
        const linkNode = emdeSchema.text(href, [emdeSchema.marks.link.create({ href })]);
        view.dispatch(view.state.tr.insert(from, linkNode).scrollIntoView());
      }
      view.focus();
      return;
    }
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
    executeSlashCommandOnView(view, st, commandId);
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
              createFocusHighlightPlugin(),
              createChipSelectionPlugin(),
              createSelectionOverlayPlugin(host),
            ]
          : [
              createImeGuardPlugin(),
              createSearchPlugin(),
              createFocusHighlightPlugin(),
              createChipSelectionPlugin(),
              createSelectionOverlayPlugin(host),
              keymap({
                ArrowDown: handleTableVerticalEscape(1),
                ArrowUp: handleTableVerticalEscape(-1),
              }),
              tableEditing(),
              history({ depth: 200, newGroupDelay: 350 }),
              createSelectionWrapPlugin(),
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
                "Mod-u": toggleMark(emdeSchema.marks.underline),
                "Mod-`": toggleMark(emdeSchema.marks.code),
                "Alt-Shift-5": toggleMark(emdeSchema.marks.strike),
                "Mod-.": toggleMark(emdeSchema.marks.sup),
                "Mod-,": toggleMark(emdeSchema.marks.sub),
                "Mod-1": setHeadingLevel(1),
                "Mod-2": setHeadingLevel(2),
                "Mod-3": setHeadingLevel(3),
                "Mod-4": setHeadingLevel(4),
                "Mod-5": setHeadingLevel(5),
                "Mod-6": setHeadingLevel(6),
                "Shift-Mod-0": setParagraphBlock(),
                "Shift-Ctrl-1": setHeadingLevel(1),
                "Shift-Ctrl-2": setHeadingLevel(2),
                "Shift-Ctrl-3": setHeadingLevel(3),
                "Shift-Ctrl-4": setHeadingLevel(4),
                "Shift-Ctrl-5": setHeadingLevel(5),
                "Shift-Ctrl-6": setHeadingLevel(6),
                "Mod-Alt-=": adjustHeadingLevel(1),
                "Mod-Alt--": adjustHeadingLevel(-1),
                "Shift-Ctrl->": toggleBlockquote,
                "Shift-Mod-q": toggleBlockquote,
                "Shift-Mod-]": toggleListKind("bullet"),
                "Shift-Mod-[": toggleListKind("ordered"),
                "Shift-Mod-x": toggleListKind("task"),
                "Mod-\\": clearInlineFormatting,
                "Mod-l": selectCurrentLine,
                "Mod-d": selectCurrentWord,
                "Shift-Mod-c": (_st, _dispatch, v) => (v ? copySelectionAsMarkdown(v, host) : false),
                "Shift-Mod-v": (_st, _dispatch, v) => {
                  if (!v) return false;
                  pastePlainTextIntoView(v);
                  return true;
                },
                "Mod-t": (_st, _dispatch, v) => (v ? insertDocumentBlock("table", v) : false),
                "Shift-Mod-k": (_st, _dispatch, v) =>
                  v ? insertDocumentBlock("code_block", v) : false,
                "Shift-Mod-m": (_st, _dispatch, v) =>
                  v ? insertDocumentBlock("math_block", v) : false,
                "Shift-Mod-i": () => {
                  if (!callbacksRef.current.onPickImage) return false;
                  callbacksRef.current.onPickImage();
                  return true;
                },
                "Shift-Mod-l": (st, _dispatch, v) => {
                  if (!v) return false;
                  const { from, to } = st.selection;
                  const coords = v.coordsAtPos(from);
                  setLinkPopover({
                    left: coords.left,
                    top: coords.bottom + 6,
                    from,
                    to,
                    initialHref: "",
                    hasExistingLink: false,
                  });
                  return true;
                },
                "Mod-Enter": (s, d, v) => (isInTable(s) ? addRowAfter(s, d, v) : false),
                "Shift-Mod-Enter": (s, d, v) => (isInTable(s) ? exitTableToAdjacentBlock(1)(s, d, v) : false),
                "Shift-Mod-Backspace": (s, d) => (isInTable(s) ? deleteRow(s, d) : false),
                "Alt-ArrowUp": (s, d) => (isInTable(s) ? moveTableRow(-1)(s, d) : false),
                "Alt-ArrowDown": (s, d) => (isInTable(s) ? moveTableRow(1)(s, d) : false),
                "Alt-ArrowLeft": (s, d) => (isInTable(s) ? moveTableColumn(-1)(s, d) : false),
                "Alt-ArrowRight": (s, d) => (isInTable(s) ? moveTableColumn(1)(s, d) : false),
                "Shift-Enter": (st, dispatch) => {
                  if (dispatch) {
                    dispatch(
                      st.tr
                        .replaceSelectionWith(emdeSchema.nodes.hard_break.create())
                        .scrollIntoView()
                    );
                  }
                  return true;
                },
                Enter: handleSmartEnter,
                Backspace: handleSmartBackspace,
                Tab: (s, d, v) =>
                  isInTable(s) ? handleSmartTableTab(s, d, v) : sinkListItem(emdeSchema.nodes.list_item)(s, d),
                "Shift-Tab": (s, d, v) =>
                  isInTable(s)
                    ? goToNextCell(-1)(s, d, v)
                    : liftListItem(emdeSchema.nodes.list_item)(s, d),
                ArrowRight: handleExitInlineMarkRight,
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
      nodeViews: createEmdeNodeViews({
        readOnly,
        getDocKey: () => docKeyRef.current,
        getViewMode: () => viewModeRef.current,
        getTheme: () => themeRef.current,
        getF8Highlights: () => f8Ref.current,
        onInspectSourceAnchor: (raw) => void inspectSourceAnchor(raw),
        onFindReferences: (q) => callbacksRef.current.onFindReferences(q),
        onToggleF8Term: (term, clearOnly) => callbacksRef.current.onToggleF8Term(term, clearOnly),
        onClearAllF8: () => callbacksRef.current.onClearAllF8(),
        onSelectInspector: (sel) => callbacksRef.current.onSelectInspector(sel),
        onExtractDiagram: (pos, lang, code, png) =>
          callbacksRef.current.onExtractDiagram(pos, lang, code, png),
        onOpenContextMenu: (x, y, items) => callbacksRef.current.onOpenContextMenu(x, y, items),
        onOpenAsciiDiagram: (code, title) =>
          callbacksRef.current.onOpenLightbox?.("", title || "字符图预览", undefined, undefined, {
            code,
            title,
          }),
        onOpenSymbolContext: (loc, macro) => callbacksRef.current.onOpenSymbolContext?.(loc, macro),
        onOpenStructLayout: (sel) => callbacksRef.current.onOpenStructLayout?.(sel),
        onAnchorSynced: (label) => callbacksRef.current.onAnchorSynced?.(label),
      }),
      handleKeyDown(v, event) {
        if (referenceShortcut(event) && viewModeRef.current !== "write") {
          const query = inlineReference(v, v.state.selection.head);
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
          if (
            target?.closest("a[href]") &&
            !target.closest(".emde-codeblock-wrapper, .emde-diagram-embed")
          ) {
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
        contextmenu: (v, event) =>
          handleProseContextMenu(v, event, {
            host,
            surfaceId,
            readOnly,
            getDocKey: () => docKeyRef.current,
            getTheme: () => themeRef.current,
            getViewMode: () => viewModeRef.current,
            getAnchorChecks: () => anchorChecksRef.current,
            onInspectSourceAnchor: (raw) => void inspectSourceAnchor(raw),
            onOpenContextMenu: (x, y, items) => callbacksRef.current.onOpenContextMenu(x, y, items),
            onOpenLightbox: (src, alt, rawSrc, adaptKey) =>
              callbacksRef.current.onOpenLightbox?.(src, alt, rawSrc, adaptKey),
            onOpenLink: (href) => callbacksRef.current.onOpenLink?.(href),
            onPickImage: callbacksRef.current.onPickImage
              ? () => callbacksRef.current.onPickImage?.()
              : undefined,
            onTrackSymbol: (sym, code) => callbacksRef.current.onTrackSymbol?.(sym, code),
            onFindReferences: (q) => callbacksRef.current.onFindReferences(q),
            onOpenLinkPopover: setLinkPopover,
          }),
        mousedown: (v, event) =>
          handleProseEditorMouseDown(v, event, {
            host,
            surfaceId,
            readOnly,
            inlineCodeNav,
            clickState: clickStateRef.current,
            setPointerDown: (down) => {
              isPointerDownRef.current = down;
            },
            setManualDragAnchor: (anchor) => {
              manualDragAnchorRef.current = anchor;
            },
            getDocKey: () => docKeyRef.current,
            getViewMode: () => viewModeRef.current,
            onSelectInspector: (sel) => callbacksRef.current.onSelectInspector(sel),
            onOpenLink: (href) => callbacksRef.current.onOpenLink?.(href),
            onOpenLightbox: (src, alt, rawSrc, adaptKey) =>
              callbacksRef.current.onOpenLightbox?.(src, alt, rawSrc, adaptKey),
            onInspectSourceAnchor: (raw) => void inspectSourceAnchor(raw),
            onTrackSymbol: (sym, code) => callbacksRef.current.onTrackSymbol?.(sym, code),
          }),
      },
      dispatchTransaction(tr) {
        const nextState = view.state.apply(tr);
        view.updateState(nextState);

        if (!readOnly) {
          const openLangPos = tr.getMeta(META_AUTO_OPEN_LANG_PICKER);
          if (typeof openLangPos === "number") {
            const domNode = view.nodeDOM(openLangPos) as HTMLElement | null;
            domNode?.dispatchEvent(new CustomEvent("emde-open-lang-picker"));
          }
          const focusCodePos = tr.getMeta(META_AUTO_FOCUS_CODE);
          if (typeof focusCodePos === "number") {
            const domNode = view.nodeDOM(focusCodePos) as HTMLElement | null;
            domNode?.dispatchEvent(new CustomEvent("emde-focus-code"));
          }
          const openEditPos = tr.getMeta(META_AUTO_OPEN_EDIT);
          if (typeof openEditPos === "number") {
            const domNode = view.nodeDOM(openEditPos) as HTMLElement | null;
            domNode?.dispatchEvent(new CustomEvent("emde-open-edit"));
          }
        }

        if (!readOnly && isHistoryTransaction(tr)) {
          callbacksRef.current.onHistoryApplied?.();
        }

        if (!readOnly && tr.docChanged) {
          if (!tr.getMeta("emdeExternalSync")) {
            const serialized = serializeDocToMarkdown(nextState.doc, ctxRef.current);
            lastEmittedRef.current = serialized;
            callbacksRef.current.onChange(serialized);
          }
          const nextOutline = extractOutline(nextState.doc);
          if (
            outline.length !== nextOutline.length ||
            nextOutline.some(
              (item, i) =>
                item.pos !== outline[i].pos ||
                item.level !== outline[i].level ||
                item.text !== outline[i].text
            )
          ) {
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
                curView.state.tr.setSelection(TextSelection.create(curView.state.doc, aPos, fPos))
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
      if (anchorChecksRef.current.length > 0) {
        broadcastAnchorChecksToCodeBlocks(anchorChecksRef.current, view);
        broadcastAnchorChecksToComments(anchorChecksRef.current, view);
      }
    }

    const getScrollContainer = () =>
      host.closest(".emde-document-scroll, .emde-ctx-md-rendered") as HTMLElement | null;

    // Clicking the empty canvas space below a trailing non-paragraph block (table, code block,
    // math block, hr) appends & focuses a fresh paragraph cleanly so users are never trapped.
    const trailingCanvasEl = readOnly ? null : (getScrollContainer() ?? host);
    const onTrailingCanvasMouseDown = (ev: MouseEvent) => {
      if (
        ev.button !== 0 ||
        ev.ctrlKey ||
        ev.metaKey ||
        ev.altKey ||
        ev.shiftKey
      ) {
        return;
      }
      if (ev.target !== trailingCanvasEl && ev.target !== host) return;
      const box = trailingCanvasEl?.getBoundingClientRect();
      if (box && ev.clientX >= box.right - 16) return;
      const pmRect = view.dom.getBoundingClientRect();
      if (ev.clientY <= pmRect.bottom + 4) return;

      ev.preventDefault();
      const { doc: curDoc } = view.state;
      const last = curDoc.lastChild;
      if (last && last.type === emdeSchema.nodes.paragraph) {
        const endPos = Math.max(1, curDoc.content.size - 1);
        view.dispatch(
          view.state.tr
            .setSelection(TextSelection.create(curDoc, endPos))
            .scrollIntoView()
        );
      } else {
        const insertAt = curDoc.content.size;
        const tr = view.state.tr.insert(insertAt, emdeSchema.nodes.paragraph.create());
        tr.setSelection(TextSelection.create(tr.doc, insertAt + 1));
        view.dispatch(tr.scrollIntoView());
      }
      view.focus();
    };
    trailingCanvasEl?.addEventListener("mousedown", onTrailingCanvasMouseDown);

    if (editorRef) {
      editorRef.current = createProseMirrorEditorHandle({
        view,
        getScrollContainer,
        setRoundtripCtx: (nextCtx) => {
          ctxRef.current = nextCtx;
        },
      });
    }

    return () => {
      if (!readOnly) inputCaretController.hide();
      trailingCanvasEl?.removeEventListener("mousedown", onTrailingCanvasMouseDown);
      unregisterSurface();
      detachInlineCodeNav();
      window.removeEventListener("mousemove", onWindowMouseMove);
      window.removeEventListener("mouseup", onWindowMouseUp);
      if (editorRef) editorRef.current = null;
      view.destroy();
      viewRef.current = null;
    };
  }, [docKey]);

  useLayoutEffect(() => {
    const view = viewRef.current;
    if (!view || markdown === lastEmittedRef.current) return;
    const { doc, ctx } = parseMarkdownToDoc(markdown, { readOnly });
    ctxRef.current = ctx;
    lastEmittedRef.current = markdown;
    const tr = view.state.tr
      .replaceWith(0, view.state.doc.content.size, doc.content)
      .setMeta("addToHistory", false)
      .setMeta("emdeExternalSync", true);
    if (
      tr.selection instanceof NodeSelection &&
      tr.selection.node.type === emdeSchema.nodes.frontmatter
    ) {
      tr.setSelection(findInitialSafeSelection(tr.doc));
    }
    view.dispatch(tr);
  }, [markdown, readOnly]);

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
