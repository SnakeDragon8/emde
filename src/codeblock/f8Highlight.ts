import { RangeSetBuilder, StateEffect, StateField, type Extension } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  keymap,
} from "@codemirror/view";
import type { F8HighlightEntry } from "@/types/emde";
import { F8_PALETTE_SIZE } from "@/app/appPrefs";

export { F8_PALETTE_SIZE };

export const setF8HighlightsEffect = StateEffect.define<F8HighlightEntry[]>();

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

interface CompiledF8Pattern {
  regex: RegExp;
  colorIndex: number;
}

function compilePatterns(entries: F8HighlightEntry[]): CompiledF8Pattern[] {
  const out: CompiledF8Pattern[] = [];
  for (const entry of entries) {
    if (!entry.term) continue;
    const isWord = /^[A-Za-z_][A-Za-z0-9_]*$/.test(entry.term);
    const regex = isWord
      ? new RegExp(`\\b${escapeRegex(entry.term)}\\b`, "g")
      : new RegExp(escapeRegex(entry.term), "g");
    out.push({ regex, colorIndex: entry.colorIndex % F8_PALETTE_SIZE });
  }
  return out;
}

/**
 * Scans ONLY `view.visibleRanges` (with small padding for multi-char word boundaries) so large
 * 10k-line C files never pay O(doc_len * terms) regex cost on every keystroke.
 */
function buildVisibleF8Decorations(
  view: EditorView,
  patterns: CompiledF8Pattern[]
): DecorationSet {
  if (!patterns.length || view.state.doc.length === 0) return Decoration.none;
  const doc = view.state.doc;
  const ranges: Array<{ from: number; to: number; colorIndex: number }> = [];

  for (const { from, to } of view.visibleRanges) {
    // Expand slice to full lines so `\b` word boundaries at viewport edges remain exact
    const lineFrom = doc.lineAt(from).from;
    const lineTo = doc.lineAt(to).to;
    const slice = view.state.sliceDoc(lineFrom, lineTo);
    if (!slice) continue;
    for (const pat of patterns) {
      pat.regex.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = pat.regex.exec(slice)) !== null) {
        if (m[0].length === 0) break;
        ranges.push({
          from: lineFrom + m.index,
          to: lineFrom + m.index + m[0].length,
          colorIndex: pat.colorIndex,
        });
      }
    }
  }

  if (ranges.length === 0) return Decoration.none;
  ranges.sort((a, b) => a.from - b.from || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  let lastEnd = -1;
  for (const r of ranges) {
    if (r.from >= lastEnd) {
      builder.add(
        r.from,
        r.to,
        Decoration.mark({
          class: `emde-f8-mark emde-f8-color-${r.colorIndex}`,
        })
      );
      lastEnd = r.to;
    }
  }
  return builder.finish();
}

export function extractTermAtSelection(view: EditorView): string | null {
  const { from, to } = view.state.selection.main;
  if (to > from) {
    const sel = view.state.sliceDoc(from, to).trim();
    if (sel.length > 0 && !sel.includes("\n") && sel.length <= 64) {
      return sel;
    }
  }
  const docLen = view.state.doc.length;
  const word =
    view.state.wordAt(from) ||
    (from > 0 ? view.state.wordAt(from - 1) : null) ||
    (from < docLen ? view.state.wordAt(from + 1) : null);
  if (!word) return null;
  const text = view.state.sliceDoc(word.from, word.to).trim();
  return text.length > 0 ? text : null;
}

export function createF8HighlightExtension(
  initialEntries: F8HighlightEntry[],
  onToggleTerm: (term: string, clearOnly: boolean) => void
): Extension {
  const entriesField = StateField.define<{
    entries: F8HighlightEntry[];
    patterns: CompiledF8Pattern[];
  }>({
    create: () => ({
      entries: initialEntries,
      patterns: compilePatterns(initialEntries),
    }),
    update(value, tr) {
      for (const eff of tr.effects) {
        if (eff.is(setF8HighlightsEffect)) {
          return {
            entries: eff.value,
            patterns: compilePatterns(eff.value),
          };
        }
      }
      return value;
    },
  });

  const decoPlugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        const st = view.state.field(entriesField);
        this.decorations = buildVisibleF8Decorations(view, st.patterns);
      }
      update(update: ViewUpdate) {
        const effectChanged = update.transactions.some((tr) =>
          tr.effects.some((e) => e.is(setF8HighlightsEffect))
        );
        if (effectChanged || update.docChanged || update.viewportChanged) {
          const st = update.state.field(entriesField);
          this.decorations = buildVisibleF8Decorations(update.view, st.patterns);
        }
      }
    },
    { decorations: (v) => v.decorations }
  );

  const keys = keymap.of([
    {
      key: "F8",
      run(view) {
        const term = extractTermAtSelection(view);
        if (!term) return false;
        onToggleTerm(term, false);
        return true;
      },
    },
    {
      key: "Shift-F8",
      run(view) {
        const term = extractTermAtSelection(view);
        if (!term) return false;
        onToggleTerm(term, true);
        return true;
      },
    },
  ]);

  return [entriesField, decoPlugin, keys];
}
