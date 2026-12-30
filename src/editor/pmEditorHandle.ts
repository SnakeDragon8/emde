import {
  closeHistory,
  redo,
  redoNoScroll,
  undo,
  undoNoScroll,
} from "prosemirror-history";
import type { Node as PMNode } from "prosemirror-model";
import type { EditorView } from "prosemirror-view";
import {
  broadcastSearchToCodeBlocks,
  clearCodeBlockFocusHighlights,
  focusDriftDrawerForAnchor,
  getCodeBlockViewForDom,
  syncAllDriftedCodeBlocks,
  syncSingleDriftAnchor,
  type CodeLineScrollOptions,
} from "@/codeblock/CodeBlockNodeView";
import { getPluginTemplateBySlashId } from "@/codeblock/codeBlockPlugins";
import { findHeadingPosByFragment } from "@/utils/linkTarget";
import { scrollElementWithinContainer } from "@/utils/scrollWithin";
import { extractOutline, flashElement, pmSearchKey } from "./editorPlugins";
import {
  parseImageFragment,
  parseMarkdownToDoc,
  type RoundtripContext,
} from "./markdownRoundtrip";
import { pmFocusHighlightKey, resolveDocPosForLine } from "./pmLineFocus";
import { emdeSchema } from "./schema";
import type { SlashMenuState } from "./SlashMenu";

export type ScrollToLineOptions = CodeLineScrollOptions;

export interface ProseMirrorEditorHandle {
  scrollToPos: (pos: number) => void;
  scrollToLine: (lineNo: number, opts?: ScrollToLineOptions) => void;
  clearFocusHighlight: () => void;
  scrollToHeading: (fragment: string) => boolean;
  extractDiagramAtPos: (pos: number, markdownImageRef: string) => void;
  restoreInlineAtPos: (pos: number, htmlSource: string) => void;
  convertToHexBlockAtPos: (pos: number, rawText: string) => void;
  replaceImageWithAnnotationEmbed: (
    pos: number,
    markdownSrc: string,
    alt: string,
    annFile: string
  ) => void;
  setSearch: (query: string, activeIndex: number) => number;
  replaceCurrent: (replacement: string) => number;
  replaceAll: (replacement: string) => number;
  clearSearch: () => void;
  flushPendingChanges: () => void;
  applyMarkdownUndoable: (nextMarkdown: string) => void;
  insertImage: (src: string, alt: string) => void;
  insertPdfExcerpt: (markdownSrc: string, alt: string) => void;
  insertMarkdownLink: (label: string, href: string) => void;
  insertMarkdownBlock: (markdown: string) => void;
  undo: (opts?: { preserveScroll?: boolean }) => boolean;
  redo: (opts?: { preserveScroll?: boolean }) => boolean;
  focus: () => void;
  focusDriftAnchor: (src: string, locatorLabel: string) => boolean;
  syncSingleDriftAnchor: (src: string, locatorLabel: string) => boolean;
  syncAllDrifted: () => number;
}

export function executeSlashCommandOnView(
  view: EditorView,
  st: SlashMenuState,
  commandId: string
): void {
  let tr = view.state.tr.delete(st.from, st.to);
  const $pos = tr.doc.resolve(st.from);
  const blockStart = $pos.before($pos.depth);
  const blockEnd = $pos.after($pos.depth);
  const emptyParagraph =
    $pos.parent.type === emdeSchema.nodes.paragraph && $pos.parent.content.size === 0;

  const insertBlock = (node: PMNode) => {
    if (emptyParagraph) {
      tr = tr.replaceWith(blockStart, blockEnd, node);
    } else {
      tr = tr.insert(blockEnd, node);
    }
  };

  const pluginTpl = getPluginTemplateBySlashId(commandId);
  if (pluginTpl) {
    insertBlock(
      emdeSchema.nodes.code_block.create(
        {
          language: pluginTpl.language,
          info: pluginTpl.info,
          fence: "```",
          live: pluginTpl.live,
        },
        pluginTpl.code ? [emdeSchema.text(pluginTpl.code)] : []
      )
    );
  } else if (commandId === "code") {
    insertBlock(
      emdeSchema.nodes.code_block.create({ language: "c", info: "c", fence: "```", live: false })
    );
  } else if (commandId === "math") {
    insertBlock(emdeSchema.nodes.math_block.create({ latex: "f(x) = a x + b" }));
  } else if (commandId === "table") {
    const th = (t: string) =>
      emdeSchema.nodes.table_header.create(
        null,
        emdeSchema.nodes.paragraph.create(null, emdeSchema.text(t))
      );
    const td = (t: string) =>
      emdeSchema.nodes.table_cell.create(
        null,
        emdeSchema.nodes.paragraph.create(null, emdeSchema.text(t))
      );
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
  } else if (commandId === "callout-note") {
    insertBlock(
      emdeSchema.nodes.blockquote.create({ callout: "note" }, emdeSchema.nodes.paragraph.create())
    );
  } else if (commandId === "callout-warning") {
    insertBlock(
      emdeSchema.nodes.blockquote.create(
        { callout: "warning" },
        emdeSchema.nodes.paragraph.create()
      )
    );
  } else if (commandId === "hr") {
    insertBlock(emdeSchema.nodes.horizontal_rule.create());
  }

  view.dispatch(tr.scrollIntoView());
  view.focus();
}

export function createProseMirrorEditorHandle(opts: {
  view: EditorView;
  getScrollContainer: () => HTMLElement | null;
  setRoundtripCtx: (nextCtx: RoundtripContext) => void;
  flushPendingChanges?: () => void;
}): ProseMirrorEditorHandle {
  const { view, getScrollContainer, setRoundtripCtx, flushPendingChanges } = opts;
  let focusSeq = 0;

  const clearProseFocus = () => {
    if (pmFocusHighlightKey.getState(view.state)?.spec) {
      view.dispatch(view.state.tr.setMeta(pmFocusHighlightKey, null));
    }
  };

  return {
    scrollToPos(pos: number) {
      const domInfo = view.domAtPos(Math.min(pos + 1, view.state.doc.content.size));
      const el = domInfo.node instanceof HTMLElement ? domInfo.node : domInfo.node.parentElement;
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
      const el = domInfo.node instanceof HTMLElement ? domInfo.node : domInfo.node.parentElement;
      scrollElementWithinContainer(el, getScrollContainer(), {
        block: "start",
        behavior: "smooth",
      });
      flashElement(el);
      return true;
    },
    scrollToLine(lineNo: number, scrollOpts?: ScrollToLineOptions) {
      const target = resolveDocPosForLine(view.state.doc, lineNo);
      if (!target) return;
      const scrollContainer = getScrollContainer();
      const persistent = scrollOpts?.persistent ?? false;

      if (target.kind === "code_block") {
        const nodeDom = view.nodeDOM(target.pos);
        if (nodeDom instanceof HTMLElement) {
          const cbView = getCodeBlockViewForDom(nodeDom);
          if (cbView) {
            clearProseFocus();
            clearCodeBlockFocusHighlights(view, cbView);
            if (cbView.scrollToCodeLine(target.innerLine, scrollContainer, scrollOpts)) {
              return;
            }
          }
        }
      }

      clearCodeBlockFocusHighlights(view);

      if (persistent) {
        const prev = pmFocusHighlightKey.getState(view.state)?.spec ?? null;
        const from = target.pos;
        const to = target.pos + target.node.nodeSize;
        const flash = scrollOpts?.flash !== false;
        const shouldDispatch =
          !prev ||
          prev.from !== from ||
          prev.to !== to ||
          prev.symbol !== scrollOpts?.symbol ||
          flash;
        if (shouldDispatch) {
          view.dispatch(
            view.state.tr.setMeta(pmFocusHighlightKey, {
              from,
              to,
              symbol: scrollOpts?.symbol,
              flash,
              flashSeq: ++focusSeq,
            })
          );
        }
      } else {
        clearProseFocus();
      }

      const nodeDom = view.nodeDOM(target.pos);
      const blockEl: HTMLElement | null =
        nodeDom instanceof HTMLElement
          ? nodeDom
          : view.domAtPos(Math.min(target.pos + 1, view.state.doc.content.size)).node.parentElement;

      let scrollEl = blockEl;
      if (blockEl && scrollContainer && scrollOpts?.symbol) {
        const containerHeight = scrollContainer.clientHeight;
        const blockHeight = blockEl.getBoundingClientRect().height;
        if (containerHeight > 0 && blockHeight > containerHeight * 0.55) {
          const symEl = blockEl.querySelector<HTMLElement>("[data-focus-symbol='true']");
          if (symEl) scrollEl = symEl;
        }
      }

      scrollElementWithinContainer(scrollEl, scrollContainer, {
        block: "center",
        behavior: scrollOpts?.instant ? "auto" : "smooth",
      });
      scrollOpts?.onScrolled?.();
      if (!persistent && scrollOpts?.flash !== false) {
        flashElement(blockEl);
      }
    },
    clearFocusHighlight() {
      clearProseFocus();
      clearCodeBlockFocusHighlights(view);
    },
    extractDiagramAtPos(pos: number, markdownImageRef: string) {
      const node = view.state.doc.nodeAt(pos);
      if (!node || node.type !== emdeSchema.nodes.code_block) return;
      const match = markdownImageRef.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
      if (!match) return;
      const alt = match[1];
      const src = match[2];
      const route = parseImageFragment(src);
      const diagramNode = emdeSchema.nodes.diagram_embed.create({
        alt,
        src,
        emdeFile: route.kind === "diagram" ? route.emdeFile : "",
      });
      const tr = closeHistory(view.state.tr.replaceWith(pos, pos + node.nodeSize, diagramNode));
      view.dispatch(tr);
    },
    restoreInlineAtPos(pos: number, htmlSource: string) {
      const node = view.state.doc.nodeAt(pos);
      if (!node || node.type !== emdeSchema.nodes.diagram_embed) return;
      const codeNode = emdeSchema.nodes.code_block.create(
        { language: "html", info: "html live", fence: "```", live: true },
        htmlSource ? [emdeSchema.text(htmlSource)] : []
      );
      view.dispatch(closeHistory(view.state.tr.replaceWith(pos, pos + node.nodeSize, codeNode)));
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
    replaceImageWithAnnotationEmbed(
      pos: number,
      markdownSrc: string,
      alt: string,
      annFile: string
    ) {
      const safePos = Math.min(pos, view.state.doc.content.size);
      const $pos = view.state.doc.resolve(safePos);
      const parent = $pos.parent;
      const annNode = emdeSchema.nodes.diagram_embed.create({
        alt,
        src: markdownSrc,
        emdeFile: annFile,
      });
      // If the image is the sole child of its paragraph, replace the whole paragraph cleanly
      if (parent.type === emdeSchema.nodes.paragraph && parent.childCount === 1) {
        const start = $pos.before($pos.depth);
        const end = $pos.after($pos.depth);
        view.dispatch(closeHistory(view.state.tr.replaceWith(start, end, annNode)));
      } else {
        const imgNode = view.state.doc.nodeAt(safePos);
        if (imgNode && imgNode.type === emdeSchema.nodes.image) {
          const insertPos = $pos.after(1);
          const tr = view.state.tr.delete(safePos, safePos + imgNode.nodeSize);
          tr.insert(tr.mapping.map(insertPos), annNode);
          view.dispatch(closeHistory(tr));
        }
      }
    },
    setSearch(query: string, activeIndex: number): number {
      const tr = view.state.tr.setMeta(pmSearchKey, { query, activeIndex });
      view.dispatch(tr);
      const searchState = pmSearchKey.getState(view.state);
      const activeMatch =
        searchState && searchState.activeIndex >= 0
          ? searchState.matches[searchState.activeIndex] ?? null
          : null;
      const scroller = getScrollContainer();
      const handledByCodeBlock = broadcastSearchToCodeBlocks(view, query, activeMatch, scroller);
      if (activeMatch && !handledByCodeBlock) {
        const domInfo = view.domAtPos(activeMatch.from);
        const el = domInfo.node instanceof HTMLElement ? domInfo.node : domInfo.node.parentElement;
        scrollElementWithinContainer(el, scroller, {
          block: "center",
          behavior: "smooth",
        });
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
      const nextSt = pmSearchKey.getState(view.state);
      const nextMatch =
        nextSt && nextSt.activeIndex >= 0 ? nextSt.matches[nextSt.activeIndex] ?? null : null;
      broadcastSearchToCodeBlocks(view, nextSt?.query ?? "", nextMatch, getScrollContainer());
      return nextSt?.matches.length ?? 0;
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
      broadcastSearchToCodeBlocks(view, "", null, null);
      return st.matches.length;
    },
    clearSearch() {
      view.dispatch(view.state.tr.setMeta(pmSearchKey, { query: "", activeIndex: -1 }));
      broadcastSearchToCodeBlocks(view, "", null, null);
    },
    flushPendingChanges() {
      flushPendingChanges?.();
    },
    applyMarkdownUndoable(nextMarkdown: string) {
      const { doc: nextDoc, ctx: nextCtx } = parseMarkdownToDoc(nextMarkdown);
      setRoundtripCtx(nextCtx);
      const tr = closeHistory(
        view.state.tr.replaceWith(0, view.state.doc.content.size, nextDoc.content)
      );
      view.dispatch(tr);
      view.focus();
    },
    insertImage(src: string, alt: string) {
      const imgNode = emdeSchema.nodes.image.create({ src, alt });
      view.dispatch(view.state.tr.replaceSelectionWith(imgNode).scrollIntoView());
      view.focus();
    },
    insertPdfExcerpt(markdownSrc: string, alt: string) {
      const embedNode = emdeSchema.nodes.diagram_embed.create({
        alt,
        src: markdownSrc,
        emdeFile: markdownSrc,
        rawId: null,
      });
      const { $from } = view.state.selection;
      const depth = $from.depth;
      const isEmptyPara =
        depth >= 1 &&
        $from.parent.type === emdeSchema.nodes.paragraph &&
        $from.parent.content.size === 0;
      let tr = view.state.tr;
      if (isEmptyPara) {
        tr = tr.replaceWith($from.before(depth), $from.after(depth), embedNode);
      } else {
        const insertAt = depth >= 1 ? $from.after(1) : view.state.doc.content.size;
        tr = tr.insert(insertAt, embedNode);
      }
      view.dispatch(closeHistory(tr.scrollIntoView()));
      view.focus();
    },
    insertMarkdownLink(label: string, href: string) {
      const linkMark = emdeSchema.marks.link.create({ href });
      const textNode = emdeSchema.text(label, [linkMark]);
      const { $from } = view.state.selection;
      let tr = view.state.tr;
      if ($from.parent.inlineContent) {
        tr = tr.replaceSelectionWith(textNode, false);
      } else {
        const insertAt = $from.depth >= 1 ? $from.after(1) : view.state.doc.content.size;
        tr = tr.insert(insertAt, emdeSchema.nodes.paragraph.create(null, [textNode]));
      }
      view.dispatch(closeHistory(tr.scrollIntoView()));
      view.focus();
    },
    insertMarkdownBlock(markdown: string) {
      const { doc: parsed } = parseMarkdownToDoc(markdown);
      if (parsed.content.size === 0) return;
      const { $from } = view.state.selection;
      const depth = $from.depth;
      const isEmptyPara =
        depth >= 1 &&
        $from.parent.type === emdeSchema.nodes.paragraph &&
        $from.parent.content.size === 0;
      let tr = view.state.tr;
      if (isEmptyPara) {
        tr = tr.replaceWith($from.before(depth), $from.after(depth), parsed.content);
      } else {
        const insertAt = depth >= 1 ? $from.after(1) : view.state.doc.content.size;
        tr = tr.insert(insertAt, parsed.content);
      }
      view.dispatch(closeHistory(tr.scrollIntoView()));
      view.focus();
    },
    undo(undoOpts?: { preserveScroll?: boolean }): boolean {
      const applied = (undoOpts?.preserveScroll ? undoNoScroll : undo)(view.state, view.dispatch);
      if (applied && !undoOpts?.preserveScroll) {
        view.focus();
      }
      return applied;
    },
    redo(redoOpts?: { preserveScroll?: boolean }): boolean {
      const applied = (redoOpts?.preserveScroll ? redoNoScroll : redo)(view.state, view.dispatch);
      if (applied && !redoOpts?.preserveScroll) {
        view.focus();
      }
      return applied;
    },
    focus() {
      view.focus();
    },
    focusDriftAnchor(src: string, locatorLabel: string): boolean {
      return focusDriftDrawerForAnchor(src, locatorLabel, view);
    },
    syncSingleDriftAnchor(src: string, locatorLabel: string): boolean {
      return syncSingleDriftAnchor(src, locatorLabel, view);
    },
    syncAllDrifted(): number {
      return syncAllDriftedCodeBlocks(view);
    },
  };
}
