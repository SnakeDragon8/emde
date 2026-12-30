import React, { useCallback, useEffect, useLayoutEffect, useRef } from "react";
import { Annotation, Compartment, EditorState, StateEffect, StateField, Transaction } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  drawSelection,
  highlightActiveLine,
  highlightActiveLineGutter,
  keymap,
  lineNumbers,
} from "@codemirror/view";
import {
  defaultKeymap,
  history,
  historyField,
  historyKeymap,
  indentWithTab,
  invertedEffects,
  redo as cmRedo,
  undo as cmUndo,
} from "@codemirror/commands";
import { indentUnit } from "@codemirror/language";
import {
  buildCodeSurfaceLanguageExtension,
  isCLikeLang,
} from "@/codeblock/treeSitterPlugin";
import { CodeInteractions, type CodeInteractionContext } from "@/codeblock/codeInteractions";
import { createF8HighlightExtension, setF8HighlightsEffect } from "@/codeblock/f8Highlight";
import { createInactiveRegionsExtension } from "@/codeblock/inactiveRegions";
import { syncCodeSemantics } from "@/codeblock/codeSemantics";
import { buildPrintSourcePre } from "@/codeblock/driftDrawer";
import { fileLanguage } from "@/services/fileLanguage";
import type { ContextMenuEntry, F8HighlightEntry, ViewMode } from "@/types/emde";
import { dismissAllPassivePopovers } from "@/utils/overlayBus";
import {
  pulseSelectionCopy,
  readClipboardSafe,
  writeClipboardSafe,
} from "@/utils/copyFeedback";
import { buildSourceContextMenu } from "@/utils/contextMenuBuilder";
import {
  claimInteractionFocus,
  createSurfaceId,
  registerInteractionSurface,
} from "@/editor/interactionBus";

export interface SourceEditorHandle {
  flushPendingChanges: () => void;
  refreshSemantics: () => void;
  preparePrint: () => Promise<void>;
  setPrint: (printing: boolean) => void;
  scrollToLine: (lineNo: number) => void;
  setSearch: (query: string, activeIndex: number) => number;
  replaceCurrent: (query: string, activeIndex: number, replacement: string) => number;
  replaceAll: (query: string, replacement: string) => number;
  clearSearch: () => void;
  applyContentUndoable: (nextContent: string) => void;
  insertTextAtCursor: (text: string) => void;
  undo: () => boolean;
  redo: () => boolean;
}

export type SourceHistories = Map<string, { value: string; history: unknown }>;

interface SourceEditorProps {
  histories?: SourceHistories;
  language?: string;
  viewMode?: ViewMode;
  wrapped?: boolean;
  onToggleWrap?: () => void;
  f8Highlights?: F8HighlightEntry[];
  onToggleF8Term?: CodeInteractionContext["onToggleF8Term"];
  onClearAllF8?: CodeInteractionContext["onClearAllF8"];
  onOpenSymbolContext?: CodeInteractionContext["onOpenSymbolContext"];
  onFindReferences?: CodeInteractionContext["onFindReferences"];
  onScroller: (element: HTMLElement | null) => void;
  docKey: string;
  value: string;
  onChange: (next: string) => void;
  onOpenContextMenu?: (x: number, y: number, items: ContextMenuEntry[]) => void;
  editorRef?: React.MutableRefObject<SourceEditorHandle | null>;
}

// CM positions always use LF. Keep the disk separators outside its text so
// edits and undo can also preserve files with mixed LF and CRLF.
const fromTab = Annotation.define<boolean>();
const setEndings = StateEffect.define<string>();
const endingsOf = (text: string) => text.replace(/[^\r\n]/g, "").replace(/\r\n/g, "\r");
const endings = StateField.define<string>({
  create: () => "",
  update(current, tr) {
    const explicit = tr.effects.find(e => e.is(setEndings));
    if (explicit) return explicit.value;
    if (!tr.docChanged) return current;
    let result = "", cursor = 0;
    tr.changes.iterChanges((from, to, _a, _b, inserted) => {
      const start = tr.startState.doc.lineAt(from).number - 1;
      result += current.slice(cursor, start);
      cursor = tr.startState.doc.lineAt(to).number - 1;
      result += (current[start] ?? current[start - 1] ?? "\n").repeat(inserted.lines - 1);
    });
    return result + current.slice(cursor);
  },
  provide: field => invertedEffects.of(tr =>
    tr.docChanged && tr.startState.field(field) !== tr.state.field(field)
      ? [setEndings.of(tr.startState.field(field))] : []),
});

function sourceText(state: EditorState) {
  const breaks = state.field(endings);
  if (!breaks.includes("\r")) return state.doc.toString();
  if (!breaks.includes("\n")) return state.doc.sliceString(0, state.doc.length, "\r\n");
  let i = 0;
  return state.doc.toString().replace(/\n/g, () => breaks[i++] === "\r" ? "\r\n" : "\n");
}
const setSourceSearchEffect = StateEffect.define<{
  matches: Array<{ from: number; to: number }>;
  activeIndex: number;
}>();

const sourceSearchField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(decos, tr) {
    let next = decos.map(tr.changes);
    for (const eff of tr.effects) {
      if (eff.is(setSourceSearchEffect)) {
        const { matches, activeIndex } = eff.value;
        const ranges = matches.map((m, idx) =>
          Decoration.mark({
            class: idx === activeIndex ? "emde-find-match active" : "emde-find-match",
          }).range(m.from, m.to)
        );
        next = Decoration.set(ranges);
      }
    }
    return next;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export const SourceEditor: React.FC<SourceEditorProps> = React.memo((props) => {
  const {
    onScroller, docKey, value, onChange, onOpenContextMenu, editorRef, histories,
    language = fileLanguage(docKey), viewMode, wrapped, f8Highlights,
  } = props;
  const file = language !== "markdown";
  const callbacks = useRef(props);
  const wrap = useRef(new Compartment());
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const syncedValue = useRef(value);
  const onChangeRef = useRef(onChange);
  const onOpenMenuRef = useRef(onOpenContextMenu);

  useLayoutEffect(() => {
    callbacks.current = props;
    onChangeRef.current = onChange;
    onOpenMenuRef.current = onOpenContextMenu;
  });

  const wrapSelection = useCallback((prefix: string, suffix: string) => {
    const view = viewRef.current;
    if (!view) return;
    const sel = view.state.selection.main;
    if (sel.empty) return;
    const selected = view.state.sliceDoc(sel.from, sel.to);
    const wrapped = `${prefix}${selected}${suffix}`;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: wrapped },
      selection: { anchor: sel.from + prefix.length, head: sel.from + prefix.length + selected.length },
    });
    view.focus();
  }, []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const surfaceId = createSurfaceId("source-editor");
    syncedValue.current = value;

    const interactions = new CodeInteractions({
      getDocKey: () => docKey,
      getViewMode: () => callbacks.current.viewMode ?? "read",
      getF8Highlights: () => callbacks.current.f8Highlights ?? [],
      onToggleF8Term: (term, clear) => callbacks.current.onToggleF8Term?.(term, clear),
      onClearAllF8: () => callbacks.current.onClearAllF8?.(),
      onFindReferences: query => callbacks.current.onFindReferences?.(query),
      onOpenSymbolContext: (loc, result) => callbacks.current.onOpenSymbolContext?.(loc, result),
      onOpenContextMenu: (x, y, items) => onOpenMenuRef.current?.(x, y, items),
    }, surfaceId, {
      file,
      standalone: true,
      language: () => language,
      anchor: () => (file ? { src: docKey, startLine: 1 } : null),
      menu: () => ({
        collapsed: false, isPreviewable: false, isHtmlOrSvg: false,
        onCopyAll: () => writeClipboardSafe(syncedValue.current),
        wrapped: file ? callbacks.current.wrapped : true,
        onToggleWrap: file ? callbacks.current.onToggleWrap : undefined,
      }),
    });

    let version = 0;
    let timer: number | undefined;
    let print: HTMLPreElement | undefined;
    const inactive = new Set<number>();
    const analyze = async (id: number, printing = false) => {
      const doc = view.state.doc;
      const current = () => id === version && view.state.doc === doc;
      const visible = callbacks.current.viewMode !== "write";
      await syncCodeSemantics(view, current, {
        language,
        relPath: file ? docKey : null,
        anchorSrc: file ? docKey : null,
        anchorStartLine: file ? 1 : null,
        allowClangd: visible,
        showInactive: file && (printing || visible),
        applyDecorations: file && (!printing || visible),
        includeSyntax: !printing,
        inactiveLinesOut: file ? inactive : undefined,
      });
    };
    const refreshSemantics = () => {
      const id = ++version;
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void analyze(id), 80);
    };
    const setPrint = (printing: boolean) => {
      if (!file || !printing) {
        print?.remove();
        print = undefined;
      } else if (!print) {
        print = buildPrintSourcePre(view.state.doc.toString(), language, isCLikeLang(language), inactive);
        host.before(print);
      }
    };

    let pendingChangeTimer: number | null = null;
    const LARGE_SOURCE_DEBOUNCE_THRESHOLD = 24_000;
    const LARGE_SOURCE_DEBOUNCE_MS = 180;
    const flushPendingChanges = () => {
      if (pendingChangeTimer !== null) {
        window.clearTimeout(pendingChangeTimer);
        pendingChangeTimer = null;
      }
      const curView = viewRef.current;
      if (!curView) return;
      const text = sourceText(curView.state);
      if (text === syncedValue.current) return;
      syncedValue.current = text;
      onChangeRef.current(text);
    };

    const cached = file && histories?.get(docKey);
    const state = EditorState.create({
      doc: value,
      extensions: [
        endings.init(() => endingsOf(value)),
        cached && cached.value === value ? historyField.init(() => cached.history) : [],
        EditorState.tabSize.of(4),
        indentUnit.of("    "),
        lineNumbers(),
        buildCodeSurfaceLanguageExtension(language),
        ...(file ? [createInactiveRegionsExtension()] : []),
        createF8HighlightExtension([], (term, clear) => callbacks.current.onToggleF8Term?.(term, clear)),
        interactions.extensions(),
        ...(file ? [wrap.current.of(wrapped ? EditorView.lineWrapping : [])] : [EditorView.lineWrapping]),
        drawSelection({ drawRangeCursor: false }),
        highlightActiveLine(),
        highlightActiveLineGutter(),
        EditorView.updateListener.of((u) => {
          if (u.selectionSet) {
            const hasSel = !u.state.selection.main.empty;
            u.view.dom.classList.toggle("cm-has-selection", hasSel);
          }
          if (u.docChanged) refreshSemantics();
          if (u.docChanged && !u.transactions.some(tr => tr.annotation(fromTab))) {
            if (u.state.doc.length > LARGE_SOURCE_DEBOUNCE_THRESHOLD) {
              if (pendingChangeTimer !== null) window.clearTimeout(pendingChangeTimer);
              pendingChangeTimer = window.setTimeout(flushPendingChanges, LARGE_SOURCE_DEBOUNCE_MS);
            } else {
              if (pendingChangeTimer !== null) {
                window.clearTimeout(pendingChangeTimer);
                pendingChangeTimer = null;
              }
              const text = sourceText(u.state);
              if (text === syncedValue.current) return;
              syncedValue.current = text;
              onChangeRef.current(text);
            }
          }
        }),
        history(),
        sourceSearchField,
        keymap.of([indentWithTab, ...defaultKeymap.filter(binding => binding.key !== "Mod-/"), ...historyKeymap]),
        EditorView.domEventHandlers({
          keydown(ev, cmView) {
            if (
              document.documentElement.getAttribute("data-caret-mode") === "overtype" &&
              !ev.isComposing &&
              !ev.ctrlKey &&
              !ev.metaKey &&
              !ev.altKey &&
              ev.key.length === 1
            ) {
              const sel = cmView.state.selection.main;
              if (sel.empty && sel.head < cmView.state.doc.length) {
                const line = cmView.state.doc.lineAt(sel.head);
                if (sel.head < line.to) {
                  ev.preventDefault();
                  cmView.dispatch({
                    changes: { from: sel.head, to: sel.head + 1, insert: ev.key },
                    selection: { anchor: sel.head + ev.key.length },
                  });
                  return true;
                }
              }
            }
            return false;
          },
          mousedown() {
            claimInteractionFocus(surfaceId);
            return false;
          },
          copy(_ev, cmView) {
            if (!cmView.state.selection.main.empty) {
              pulseSelectionCopy(cmView.dom.querySelector(".cm-selectionLayer"));
            }
            return false;
          },
          contextmenu(event, cmView) {
            if (file) return false;
            if (interactions.hasCodeContextAt(event.clientX, event.clientY)) {
              interactions.openMenu(event);
              return true;
            }
            if (!onOpenMenuRef.current) return false;
            event.preventDefault();
            event.stopPropagation();
            dismissAllPassivePopovers();
            const sel = cmView.state.selection.main;
            const hasSel = !sel.empty;
            const selectedText = hasSel ? cmView.state.sliceDoc(sel.from, sel.to) : "";
            const items = buildSourceContextMenu({
              hasSelection: hasSel,
              core: {
                hasSelection: hasSel,
                onCut: () => {
                  if (!hasSel) return;
                  writeClipboardSafe(selectedText);
                  cmView.dispatch({ changes: { from: sel.from, to: sel.to, insert: "" } });
                  cmView.focus();
                },
                onCopy: () => {
                  if (!hasSel) return;
                  writeClipboardSafe(selectedText);
                  pulseSelectionCopy(cmView.dom.querySelector(".cm-selectionLayer"));
                  cmView.focus();
                },
                onPaste: () => {
                  void readClipboardSafe().then((clip) => {
                    if (!clip || viewRef.current !== cmView) return;
                    const cur = cmView.state.selection.main;
                    const insert = cmView.state.toText(clip);
                    cmView.dispatch({
                      changes: { from: cur.from, to: cur.to, insert },
                      selection: { anchor: cur.from + insert.length },
                    });
                    cmView.focus();
                  });
                },
                onSelectAll: () => {
                  cmView.dispatch({ selection: { anchor: 0, head: cmView.state.doc.length } });
                  cmView.focus();
                },
              },
              onWrapSyntax: (prefix, suffix) => wrapSelection(prefix, suffix),
            });
            onOpenMenuRef.current(event.clientX, event.clientY, items);
            return true;
          },
        }),
      ],
    });

    const view = new EditorView({ state, parent: host });
    viewRef.current = view;
    onScroller(view.scrollDOM);

    interactions.attach(view);
    const menu = (event: MouseEvent) => interactions.openMenu(event);
    if (file) host.addEventListener("contextmenu", menu);
    refreshSemantics();
    const unregisterSurface = registerInteractionSurface(surfaceId, () => {
      const sel = view.state.selection.main;
      if (!sel.empty) view.dispatch({ selection: { anchor: sel.head } });
    });

    if (editorRef) {
      editorRef.current = {
        flushPendingChanges,
        refreshSemantics,
        setPrint,
        preparePrint: async () => {
          if (file) await analyze(version, true);
        },
        scrollToLine(lineNo: number) {
          const clamped = Math.max(1, Math.min(lineNo, view.state.doc.lines));
          const line = view.state.doc.line(clamped);
          view.dispatch({
            selection: { anchor: line.from, head: line.to },
            effects: EditorView.scrollIntoView(line.from, { y: "center" }),
          });
          view.focus();
        },
        setSearch(query: string, activeIndex: number): number {
          const q = query.trim().toLowerCase();
          if (!q) {
            view.dispatch({
              effects: setSourceSearchEffect.of({ matches: [], activeIndex: -1 }),
            });
            return 0;
          }
          const text = view.state.doc.toString().toLowerCase();
          const matches: Array<{ from: number; to: number }> = [];
          let start = 0;
          while (start < text.length) {
            const idx = text.indexOf(q, start);
            if (idx < 0) break;
            matches.push({ from: idx, to: idx + q.length });
            start = idx + q.length;
          }
          const clampedIdx =
            matches.length > 0 ? ((activeIndex % matches.length) + matches.length) % matches.length : -1;
          const effects: StateEffect<unknown>[] = [
            setSourceSearchEffect.of({ matches, activeIndex: clampedIdx }),
          ];
          if (clampedIdx >= 0) {
            effects.push(EditorView.scrollIntoView(matches[clampedIdx].from, { y: "center" }));
          }
          view.dispatch({ effects });
          return matches.length;
        },
        replaceCurrent(query: string, activeIndex: number, replacement: string): number {
          const q = query.trim().toLowerCase();
          if (!q) return 0;
          const text = view.state.doc.toString().toLowerCase();
          const matches: Array<{ from: number; to: number }> = [];
          let start = 0;
          while (start < text.length) {
            const idx = text.indexOf(q, start);
            if (idx < 0) break;
            matches.push({ from: idx, to: idx + q.length });
            start = idx + q.length;
          }
          if (matches.length === 0) return 0;
          const idx = ((activeIndex % matches.length) + matches.length) % matches.length;
          const target = matches[idx];
          view.dispatch({
            changes: { from: target.from, to: target.to, insert: replacement },
          });
          return editorRef.current?.setSearch(query, idx) ?? 0;
        },
        replaceAll(query: string, replacement: string): number {
          const q = query.trim().toLowerCase();
          if (!q) return 0;
          const text = view.state.doc.toString().toLowerCase();
          const changes: Array<{ from: number; to: number; insert: string }> = [];
          let start = 0;
          while (start < text.length) {
            const idx = text.indexOf(q, start);
            if (idx < 0) break;
            changes.push({ from: idx, to: idx + q.length, insert: replacement });
            start = idx + q.length;
          }
          if (changes.length === 0) return 0;
          view.dispatch({ changes });
          editorRef.current?.setSearch(query, 0);
          return changes.length;
        },
        clearSearch() {
          view.dispatch({
            effects: setSourceSearchEffect.of({ matches: [], activeIndex: -1 }),
          });
        },
        applyContentUndoable(nextContent: string) {
          const nextDoc = view.state.toText(nextContent);
          const nextEndings = endingsOf(nextContent);
          if (view.state.doc.eq(nextDoc) && view.state.field(endings) === nextEndings) return;
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: nextDoc },
            effects: setEndings.of(nextEndings),
          });
        },
        insertTextAtCursor(text: string) {
          const sel = view.state.selection.main;
          view.dispatch({
            changes: { from: sel.from, to: sel.to, insert: text },
            selection: { anchor: sel.from + text.length },
            scrollIntoView: true,
          });
          view.focus();
        },
        undo(): boolean {
          return cmUndo(view);
        },
        redo(): boolean {
          return cmRedo(view);
        },
      };
    }

    return () => {
      flushPendingChanges();
      ++version;
      window.clearTimeout(timer);
      if (file) host.removeEventListener("contextmenu", menu);
      if (file) histories?.set(docKey, { value: syncedValue.current, history: view.state.field(historyField) });
      interactions.destroy();
      setPrint(false);
      unregisterSurface();
      if (editorRef) editorRef.current = null;
      onScroller(null);
      view.destroy();
      viewRef.current = null;
    };
  }, [docKey, language, wrapSelection, onScroller]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: setF8HighlightsEffect.of(f8Highlights ?? []) });
  }, [docKey, f8Highlights]);

  useEffect(() => {
    if (file) viewRef.current?.dispatch({ effects: wrap.current.reconfigure(wrapped ? EditorView.lineWrapping : []) });
  }, [docKey, file, wrapped]);

  useEffect(() => {
    editorRef?.current?.refreshSemantics();
  }, [docKey, viewMode]);

  useEffect(() => {
    const view = viewRef.current;
    if (!view || syncedValue.current === value) return;
    syncedValue.current = value;
    const next = view.state.toText(value);
    if (!view.state.doc.eq(next) || view.state.field(endings) !== endingsOf(value)) {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: next },
        effects: setEndings.of(endingsOf(value)),
        annotations: [fromTab.of(true), Transaction.addToHistory.of(false)],
      });
    }
  }, [value]);

  return <div className={file ? "emde-source-editor emde-cm-host" : "emde-source-editor"} data-language={language} data-testid="source-editor" ref={hostRef} />;
});
